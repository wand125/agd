import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "agd-accounts-"));
  roots.push(home);
  return home;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// 設定は import 時に確定するため、別プロセスで読み込んで他のテストと分離する。
async function inspect(home: string, code: string, dirs?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.AGD_CLAUDE_CONFIG_DIRS;
  if (dirs !== undefined) env.AGD_CLAUDE_CONFIG_DIRS = dirs;
  const proc = Bun.spawn([process.execPath, "-e", `
    import * as config from ${JSON.stringify(join(import.meta.dir, "../web/config.ts"))};
    import * as logs from ${JSON.stringify(join(import.meta.dir, "../web/logs.ts"))};
    import * as detect from ${JSON.stringify(join(import.meta.dir, "../web/detect.ts"))};
    ${code}
  `], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(out);
}
function transcript(home: string, account: string, project: string, sid: string, mtime: number) {
  const dir = join(home, account, "projects", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sid}.jsonl`);
  writeFileSync(path, JSON.stringify({ cwd: `/project/${project}`, type: "summary", summary: "test" }) + "\n");
  utimesSync(path, mtime, mtime);
  return path;
}

test("自動探索は projects のあるディレクトリとシンボリックリンクを拾う", async () => {
  const home = fixture();
  mkdirSync(join(home, ".claude-work", "projects"), { recursive: true });
  mkdirSync(join(home, ".claude-empty"));
  mkdirSync(join(home, "linked", "projects"), { recursive: true });
  symlinkSync(join(home, "linked"), join(home, ".claude-link"));
  writeFileSync(join(home, ".claude-file"), "");
  const result = await inspect(home, `console.log(JSON.stringify({ dirs: config.CLAUDE_CONFIG_DIRS, multi: config.MULTI_ACCOUNT }));`);
  expect(result.dirs.map((c: any) => c.label)).toEqual(["main", "link", "work"]);
  expect(result.dirs[0].isDefault).toBe(true);
  expect(result.multi).toBe(true);
  expect(existsSync(join(home, ".claude"))).toBe(false);
});

test("明示指定は未作成でも列挙し、既定を先頭に一度だけ含める", async () => {
  const home = fixture();
  mkdirSync(join(home, ".claude-auto", "projects"), { recursive: true });
  const result = await inspect(home, `console.log(JSON.stringify({
    labels: config.CLAUDE_CONFIG_DIRS.map(c => c.label),
    fallback: config.claudeConfigDirByLabel("unknown").label,
    work: config.claudeConfigDirByLabel("work").dir
  }));`, `~/.claude-work:${home}/.claude:${home}/.claude-work/`);
  expect(result).toEqual({ labels: ["main", "work"], fallback: "main", work: join(home, ".claude-work") });
  expect(existsSync(join(home, ".claude-work"))).toBe(false);
});

test("追加ディレクトリがなければ従来どおり単一アカウントになる", async () => {
  const result = await inspect(fixture(), `console.log(JSON.stringify([config.MULTI_ACCOUNT, config.CLAUDE_CONFIG_DIRS.map(c => c.label)]));`);
  expect(result).toEqual([false, ["main"]]);
});

test("同じ sid の移動前後のログは mtime の新しい方を返す", async () => {
  const home = fixture();
  transcript(home, ".claude-work", "a-old", "moved", 1000);
  const latest = transcript(home, ".claude-work", "z-new", "moved", 2000);
  const main = transcript(home, ".claude", "main", "default", 1000);
  const result = await inspect(home, `console.log(JSON.stringify({
    path: logs.findClaudeTranscript("moved"), account: logs.claudeAccountOf("moved"),
    main: logs.findClaudeTranscript("default"), mainAccount: logs.claudeAccountOf("default"),
    missing: logs.findClaudeTranscript("missing"), unknown: logs.claudeAccountOf("missing") ?? null,
    all: logs.claudeTranscripts(), recent: detect.claudeRecent(new Set())
  }));`, join(home, ".claude-work"));
  expect(result.path).toBe(latest);
  expect(result.account).toBe("work");
  expect(result.main).toBe(main);
  expect(result.mainAccount).toBe("main");
  expect(result.missing).toBeNull();
  expect(result.unknown).toBeNull();
  expect(result.all.filter((c: any) => c.sid === "moved")).toHaveLength(1);
  expect(result.recent.find((c: any) => c.sid === "moved")).toMatchObject({ account: "work", cwd: "/project/z-new" });
});

test("アカウント間でも最新ログを選び、同じ mtime なら既定を優先する", async () => {
  const home = fixture();
  const main = transcript(home, ".claude", "a", "tie", 2000);
  transcript(home, ".claude-work", "b", "tie", 2000);
  transcript(home, ".claude", "a", "newer", 1000);
  const work = transcript(home, ".claude-work", "b", "newer", 3000);
  const result = await inspect(home, `console.log(JSON.stringify([
    logs.findClaudeTranscript("tie"), logs.claudeAccountOf("tie"),
    logs.findClaudeTranscript("newer"), logs.claudeAccountOf("newer")
  ]));`, join(home, ".claude-work"));
  expect(result).toEqual([main, "main", work, "work"]);
});

test("history は全アカウントから読み込む", async () => {
  const home = fixture();
  for (const label of ["main", "work"]) {
    const dir = join(home, label === "main" ? ".claude" : ".claude-work");
    mkdirSync(dir);
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ sessionId: label, display: `${label} prompt` }) + "\n");
  }
  expect(await inspect(home, `console.log(JSON.stringify([detect.historyPrompt("main"), detect.historyPrompt("work")]));`, join(home, ".claude-work")))
    .toEqual(["main prompt", "work prompt"]);
});
