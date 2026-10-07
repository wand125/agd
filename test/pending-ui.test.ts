import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { detectPrompt } from "../web/screen";

test("sid が無いカードでもフォーム操作と送信ができ、ログ取得は送らない", async () => {
  const requests: { path: string; body: any }[] = [];
  const context = createContext({
    localStorage: { getItem: () => null }, AbortController, setTimeout, clearTimeout,
    fetch: async (path: string, init: any) => {
      requests.push({ path, body: JSON.parse(init.body) });
      return { json: async () => ({ result: "ok" }) };
    },
    session: {
      key: "claude:pid:101", sid: "", agent: "claude", tty: "ttys001", running: true, status: "waiting",
      prompt: detectPrompt("❯ [✔] gmail\n  [ ] discord\n     Enable selected\nSpace to select · Esc to reject all"),
    },
  });
  runInContext(readFileSync(new URL("../web/public/core.js", import.meta.url), "utf8"), context);
  expect(runInContext("canOperate(session)", context)).toBe(true);
  expect(await runInContext("fetchTranscript(session)", context)).toEqual({ entries: [], start: 0, total: 0 });
  expect(requests).toEqual([]);
  await runInContext("answerPrompt(session, 2)", context);
  await runInContext("answerPrompt(session, 3)", context);
  await runInContext('sendKey(session, "Escape")', context);
  await runInContext('sendText(session, "hello")', context);
  expect(requests).toEqual([
    { path: "/api/key", body: { tty: "ttys001", cardKey: "claude:pid:101", keys: ["Down", "Space"] } },
    { path: "/api/key", body: { tty: "ttys001", cardKey: "claude:pid:101", keys: ["Down", "Down", "Enter"] } },
    { path: "/api/key", body: { tty: "ttys001", cardKey: "claude:pid:101", key: "Escape" } },
    { path: "/api/send", body: { tty: "ttys001", cardKey: "claude:pid:101", text: "hello" } },
  ]);
  runInContext('agd.multiAccount = true', context);
  expect(runInContext("accountTag(session)", context)).toBe("");
});
