import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowedCwd } from "../web/mcp/tools";
import { temporary, toolFixture } from "./mcp-fixture";

test("read-only tools hide writes and reject direct calls to disabled tools", async () => {
  const f = toolFixture(false);
  expect(f.tools.list().map(t => t.name)).toEqual(["list_sessions", "get_session", "get_last_reply"]);
  expect(f.tools.list().every(t => t.annotations?.readOnlyHint)).toBe(true);
  await expect(f.tools.call("interrupt", { id: "claude:local" }, "client")).rejects.toThrow("disabled");
  expect(f.sent).toHaveLength(0);
  expect(toolFixture().tools.list(false)).toHaveLength(3);
});

test("session responses hide terminal/account internals and normalize local, remote and finished sessions", async () => {
  const f = toolFixture();
  const rows = await f.tools.call("list_sessions", {}, "client") as any[];
  expect(rows[0]).toMatchObject({ id: "claude:local", agent: "claude", account: "work", host: "local", status: "running" });
  expect(rows[1]).toMatchObject({ id: "remote:codex:id", host: "wsl", status: "idle" });
  expect(rows[2].status).toBe("done");
  for (const row of rows) for (const field of ["tty", "cardKey", "sid", "remote", "pid", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) expect(row).not.toHaveProperty(field);
  await f.tools.call("send_message", { id: rows[1].id, text: "hello remote" }, "client");
  expect(f.sent).toEqual([{ id: "remote:codex:id", text: "hello remote" }]);
});

test("conversation caps entries, summarizes tool entries and returns the last assistant reply even after user input", async () => {
  const f = toolFixture(false, { transcript: async () => [
    { role: "thinking", text: "hidden" }, { role: "user", text: "a".repeat(5000) },
    { role: "tool_use", title: "Read", text: "file\n  content" }, { role: "tool_result", text: "result\nline" },
    { role: "assistant", text: "first" }, { role: "thinking", text: "skip" },
    { role: "assistant", text: "z".repeat(21000) }, { role: "user", text: "next" },
  ] });
  const result = await f.tools.call("get_session", { id: "claude:local" }, "client") as any;
  expect(result.entries).toHaveLength(6);
  expect(result.entries[0].text).toHaveLength(4000);
  expect(result.entries[1].text).toBe("Read: file content");
  expect(result.entries[2].text).not.toContain("\n");
  const reply = await f.tools.call("get_last_reply", { id: "claude:local" }, "client") as any;
  expect(reply.text).toHaveLength(20000);
  expect(reply.text.startsWith("first\n\n")).toBe(true);
  expect(reply.truncated).toBe(true);
  expect((await f.tools.call("get_session", { id: "claude:local", max_entries: 2 }, "client") as any).entries).toHaveLength(2);
  await expect(f.tools.call("get_session", { id: "claude:local", max_entries: -1 }, "client")).rejects.toThrow("max_entries");
});

test("mutations require a current running session, reject waiting text and cap message size", async () => {
  const f = toolFixture();
  await expect(f.tools.call("interrupt", { id: "missing" }, "client")).rejects.toThrow("Unknown session");
  await expect(f.tools.call("interrupt", { id: "claude:done" }, "client")).rejects.toThrow("not running");
  f.snapshot.sessions[0].status = "waiting";
  await expect(f.tools.call("send_message", { id: "claude:local", text: "hello" }, "client")).rejects.toThrow("answer_prompt");
  f.snapshot.sessions[0].status = "busy";
  await expect(f.tools.call("send_message", { id: "claude:local", text: "x".repeat(8001) }, "client")).rejects.toThrow("8000");
  f.snapshot.at -= 15_001;
  await expect(f.tools.call("interrupt", { id: "claude:local" }, "client")).rejects.toThrow("recently observed");
  expect(f.sent).toHaveLength(0);
});

test("writes share a 10/minute sliding limit across tools, sessions and clients", async () => {
  const f = toolFixture();
  for (let n = 0; n < 10; n++) await f.tools.call(n % 2 ? "send_message" : "interrupt",
    { id: n % 2 ? "remote:codex:id" : "claude:local", ...(n % 2 ? { text: "test" } : {}) }, "client" + n);
  await expect(f.tools.call("start_session", { cwd: "/home/test" }, "different-client")).rejects.toThrow("rate limit");
  expect(f.sent).toHaveLength(10);
  f.advance(60_000);
  await f.tools.call("start_session", { cwd: "/home/test" }, "client");
  expect(f.sent).toHaveLength(11);
});

test("answer_prompt reads fresh cursor state and records screens before and after mocked terminal input", async () => {
  let captures = 0;
  const screen = "Allow this command?\n  1. Yes\n› 2. No\n";
  const f = toolFixture(true, { capture: async () => (++captures === 1 ? screen : "working after input") });
  f.snapshot.sessions[1].status = "waiting";
  f.snapshot.sessions[1].prompt = { kind: "numbered", cursorIndex: 0, options: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }] };
  await f.tools.call("answer_prompt", { id: "remote:codex:id", choice: "Yes" }, "client");
  expect(f.sent).toEqual([{ id: "remote:codex:id", keys: ["Up", "Enter"] }]);
  expect(f.events.find(e => e.event === "write_before")?.before).toMatchObject({ screen });
  expect(f.events.find(e => e.event === "write_after")?.after).toMatchObject({ screen: "working after input" });
  await expect(f.tools.call("answer_prompt", { id: "remote:codex:id", choice: 1 }, "client")).rejects.toThrow("could not be verified");
});

test("prompt discovered on current screen blocks send even when cached status is busy", async () => {
  const f = toolFixture(true, { capture: async () => "Allow this command?\n❯ 1. Yes\n  2. No\n" });
  await expect(f.tools.call("send_message", { id: "claude:local", text: "hello" }, "client")).rejects.toThrow("answer_prompt");
  expect(f.sent).toHaveLength(0);
});

test("cwd must be a real existing directory contained in HOME, including symlink resolution", () => {
  const parent = temporary(), home = join(parent, "home"), outside = join(parent, "home-other");
  mkdirSync(home); mkdirSync(outside); mkdirSync(join(home, "project"));
  symlinkSync(outside, join(home, "escape"));
  writeFileSync(join(home, "file"), "text");
  expect(allowedCwd("~/project", home)).toBe(join(home, "project"));
  expect(allowedCwd(home, home)).toBe(home);
  for (const path of [outside, join(home, "escape"), join(home, "missing"), join(home, "file"), "relative", join(home, "..")])
    expect(() => allowedCwd(path, home)).toThrow("existing directory under HOME");
});

test("launch resolves the selected agent and account before calling the terminal mock", async () => {
  const f = toolFixture();
  await f.tools.call("start_session", { cwd: "/home/test", agent: "codex", account: "work" }, "client");
  await f.tools.call("start_session", { cwd: "/home/test" }, "client");
  expect(f.sent).toEqual([{ agent: "codex", cwd: "/home/test", account: "work" }, { agent: "claude", cwd: "/home/test", account: "main" }]);
  await expect(f.tools.call("start_session", { cwd: "/home/test", agent: "other" }, "client")).rejects.toThrow("agent");
});
