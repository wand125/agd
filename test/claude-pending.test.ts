import { expect, test } from "bun:test";
import { claudeProcesses } from "../web/detect";
import { aiTitleForSid, askPromptForSid, claudeAccountOf, findClaudeTranscript } from "../web/logs";

test("tty のある Claude 本体だけを拾い、etime を秒に直す", () => {
  const commands = [
    "claude", "claude --resume abc", "/Users/test/.local/bin/claude",
    "/Users/test/.local/share/claude/versions/2.1.0 --resume abc",
  ];
  expect(claudeProcesses(commands.map((cmd, i) => `${100 + i} 1-02:03:04 ttys00${i} ${cmd}`).join("\n")))
    .toEqual(commands.map((_, i) => ({ pid: 100 + i, tty: `ttys00${i}`, ageS: 93784 })));
  expect(claudeProcesses("1 05:12 ttys001 claude\n2 1:02:03 ttys002 claude").map(p => p.ageS))
    .toEqual([312, 3723]);
});

test("非対話・管理コマンド・ラッパー・tty の無いプロセスは除外する", () => {
  const commands = [
    "claude -p hello", "claude --print hello", "claude --print=json",
    "claude --resume abc -p hello", "claude agents --json", "claude mcp list",
    "claude auth login", "claude doctor", "claude --help", "claude --version",
    "codex", "zsh -c claude", "sh -c /Users/test/.local/bin/claude",
    "/bin/echo /Users/test/.local/share/claude/versions/2.1.0",
  ];
  expect(claudeProcesses(commands.map((cmd, i) => `${i + 1} 01:00 ttys001 ${cmd}`).join("\n")
    + "\n99 01:00 ?? claude")).toEqual([]);
});

test("sid が空ならトランスクリプト関連の値を返さない", () => {
  expect(findClaudeTranscript("")).toBeNull();
  expect(claudeAccountOf("")).toBeUndefined();
  expect(askPromptForSid("")).toBeNull();
  expect(aiTitleForSid("")).toBe("");
});

test("agents の完了前も表示し、同じ pid の登録後は sid 付きカードだけにする", async () => {
  // モジュールのモックは別プロセスに閉じ、他の検出テストに持ち越さない。
  const proc = Bun.spawn([process.execPath, "-e", `
    import { mock } from "bun:test";
    let finishAgents;
    let lsofCalls = [];
    mock.module(${JSON.stringify(new URL("../web/proc.ts", import.meta.url).pathname)}, () => ({
      sh: async args => {
        if (args[0] === "claude") return await new Promise(resolve => { finishAgents = resolve; });
        if (args[0] === "ps" && args[1] === "-axo") return "101 22:00:00 ttys001 claude\\n102 01:00 ttys002 claude --resume old";
        if (args[0] === "ps") return "101 ttys001";
        if (args[0] === "lsof") { lsofCalls.push(args); return "p101\\nn/project/one\\np102\\nn/project/two"; }
        return "";
      }
    }));
    const detect = await import(${JSON.stringify(new URL("../web/detect.ts", import.meta.url).pathname)});
    const refresh = detect.refreshClaudeRunning();
    const before = await detect.claudeRunning();
    finishAgents(JSON.stringify([{ pid: 101, sessionId: "registered", cwd: "/", startedAt: Date.now() }]));
    await refresh;
    const after = await detect.claudeRunning();
    console.log(JSON.stringify({ before, after, lsofCalls }));
  `], { env: { ...process.env, AGD_CLAUDE_CONFIG_DIRS: "", HOME: "/tmp/agd-pending-test-config" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(out);
  expect(result.before).toEqual([
    { key: "claude:pid:101", agent: "claude", sid: "", name: "one (起動中)", cwd: "/project/one", status: "waiting", running: true, pid: 101, tty: "ttys001", ageS: 79200 },
    { key: "claude:pid:102", agent: "claude", sid: "", name: "two (起動中)", cwd: "/project/two", status: "waiting", running: true, pid: 102, tty: "ttys002", ageS: 60 },
  ]);
  expect(result.after.map((s: any) => [s.pid, s.sid, s.key])).toEqual([
    [101, "registered", "claude:registered"], [102, "", "claude:pid:102"],
  ]);
  expect(result.lsofCalls).toEqual([["lsof", "-a", "-p", "101,102", "-d", "cwd", "-Fpn"]]);
});
