import { expect, test } from "bun:test";
import { buildCodexNoMcp, launchProfile, listLaunchProfiles } from "../web/launch-profiles";
import { toolFixture } from "./mcp-fixture";

// 実際の codex を呼ばない lister。args に含まれる enabled=false を反映した一覧を返す
function fakeLister(servers: string[], opts: { ignore?: string[] } = {}) {
  const calls: string[][] = [];
  const lister = async (_bin: string, args: string[]) => {
    calls.push(args);
    return servers.map(name => ({
      name,
      enabled: !(args.includes(`mcp_servers.${name}.enabled=false`) && !opts.ignore?.includes(name)),
    }));
  };
  return { lister, calls };
}

test("codex-nomcp disables every MCP server reported by mcp list", async () => {
  const { lister, calls } = fakeLister(["notion", "searxng", "computer-use", "discord", "node_repl"]);
  const r = await buildCodexNoMcp("/x/codex", "/tmp", {}, lister);
  expect(r.disabled).toEqual(["notion", "searxng", "computer-use", "discord", "node_repl"]);
  expect(r.args.slice(0, 6)).toEqual(["--disable", "plugins", "--disable", "apps", "-c", "web_search=disabled"]);
  for (const n of r.disabled) expect(r.args).toContain(`mcp_servers.${n}.enabled=false`);
  // 1 回目は BASE_ARGS で一覧、2 回目は最終引数で検証
  expect(calls.length).toBe(2);
  expect(calls[1]).toEqual(r.args);
});

test("codex-nomcp refuses to launch if any server stays enabled", async () => {
  const { lister } = fakeLister(["notion", "searxng"], { ignore: ["searxng"] });
  await expect(buildCodexNoMcp("/x/codex", "/tmp", {}, lister)).rejects.toThrow("still enabled: searxng");
});

test("codex-nomcp rejects unsafe server names instead of passing them to the shell", async () => {
  const { lister } = fakeLister(["ok", "bad name;rm"]);
  await expect(buildCodexNoMcp("/x/codex", "/tmp", {}, lister)).rejects.toThrow("unexpected MCP server name");
});

test("codex-nomcp fails closed when mcp list fails", async () => {
  await expect(buildCodexNoMcp("/x/codex", "/tmp", {}, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
});

test("profiles are looked up by own name only", () => {
  expect(launchProfile("codex-nomcp")?.agent).toBe("codex");
  expect(launchProfile("toString")).toBeUndefined();
  expect(launchProfile("--disable x")).toBeUndefined();
  expect(listLaunchProfiles().map(p => p.name)).toContain("codex-nomcp");
});

test("start_session passes the prepared profile to the launcher", async () => {
  const f = toolFixture(true);
  const r: any = await f.tools.call("start_session", { cwd: "/home/test", agent: "codex", profile: "codex-nomcp" }, "client");
  expect(r.profile).toBe("codex-nomcp");
  expect(r.disabledMcp).toEqual(["searxng"]);
  expect(f.sent.at(-1)).toEqual({ agent: "codex", cwd: "/home/test", account: "main", launch: { bin: "/bin/codex", args: ["--disable", "plugins"] } });
  await expect(f.tools.call("start_session", { cwd: "/home/test", agent: "claude", profile: "codex-nomcp" }, "client")).rejects.toThrow("is for codex");
  await expect(f.tools.call("start_session", { cwd: "/home/test", agent: "codex", profile: "nope" }, "client")).rejects.toThrow();
});
