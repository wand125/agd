import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "agd-codex-"));
  roots.push(home);
  return home;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// モジュール評価時の設定と検出キャッシュを別プロセスに閉じ込める。
async function inspect(home: string, code: string, dirs?: string, setup = "") {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.AGD_CODEX_HOMES;
  if (dirs !== undefined) env.AGD_CODEX_HOMES = dirs;
  const proc = Bun.spawn([process.execPath, "-e", `
    ${setup}
    const config = await import(${JSON.stringify(join(import.meta.dir, "../web/config.ts"))});
    const detect = await import(${JSON.stringify(join(import.meta.dir, "../web/detect.ts"))});
    const logs = await import(${JSON.stringify(join(import.meta.dir, "../web/logs.ts"))});
    ${code}
  `], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(out);
}
function rollout(home: string, account: string, sid: string, mtime: number) {
  const dir = join(home, account, "sessions", "2026", "10", "08");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-10-08T10-00-00-${sid}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: "/project", source: "cli" } }) + "\n");
  utimesSync(path, mtime, mtime);
  return path;
}

test("Codex ホームは既定を先頭に、sessions または config.toml があれば拾う", async () => {
  const home = fixture();
  mkdirSync(join(home, ".codex-work", "sessions"), { recursive: true });
  mkdirSync(join(home, ".codex-lewis"));
  writeFileSync(join(home, ".codex-lewis", "config.toml"), "");
  mkdirSync(join(home, ".codex-empty"));
  writeFileSync(join(home, ".codex-file"), "");
  symlinkSync(join(home, ".codex-work"), join(home, ".codex-link"));
  const homes = await inspect(home, 'console.log(JSON.stringify(config.CODEX_HOMES));');
  expect(homes.map((h: any) => h.label)).toEqual(["main", "lewis", "link", "work"]);
  expect(homes[0]).toEqual({ dir: join(home, ".codex"), label: "main", isDefault: true,
    sessions: join(home, ".codex/sessions"), index: join(home, ".codex/session_index.jsonl"), prompts: join(home, ".codex/prompts") });
});

test("AGD_CODEX_HOMES は未作成も含め重複を除き、自動探索を上書きする", async () => {
  const home = fixture();
  mkdirSync(join(home, ".codex-auto", "sessions"), { recursive: true });
  const code = 'console.log(JSON.stringify([config.CODEX_HOMES.map(h => h.label), config.CODEX_MULTI_ACCOUNT, config.codexHomeByLabel("unknown").label]));';
  expect(await inspect(home, code, `~/.codex-lewis:${home}/.codex:${home}/.codex-lewis/`))
    .toEqual([["main", "lewis"], true, "main"]);
  expect(await inspect(home, code, "")).toEqual([["main"], false, "main"]);
});

test("rollout の account と名前は全ホームから取得し、重複 sid は mtime を優先する", async () => {
  const home = fixture();
  rollout(home, ".codex", "dup", 1000);
  const latest = rollout(home, ".codex-lewis", "dup", 3000);
  const main = rollout(home, ".codex", "tie", 2000);
  rollout(home, ".codex-lewis", "tie", 2000);
  for (const account of [".codex", ".codex-lewis"]) {
    writeFileSync(join(home, account, "session_index.jsonl"), JSON.stringify({ id: "dup", thread_name: account }) + "\n");
  }
  const result = await inspect(home, `
    await detect.updateRolloutCache(); detect.loadCodexNames();
    console.log(JSON.stringify({ entries: [...detect.rolloutEntries()], dup: detect.rolloutById("dup"),
      tie: detect.rolloutById("tie"), recent: detect.codexRecent(new Set()) }));
  `);
  expect(result.entries).toHaveLength(2);
  expect(result.dup).toMatchObject({ path: latest, account: "lewis" });
  expect(result.tie).toMatchObject({ path: main, account: "main" });
  expect(result.recent.find((s: any) => s.sid === "dup")).toMatchObject({ account: "lewis", name: ".codex-lewis" });
});

test("実行中 Codex は選ばれた rollout の account を使い、未確定なら付けない", async () => {
  const home = fixture();
  const sid = "11111111-1111-1111-1111-111111111111";
  rollout(home, ".codex-lewis", sid, 1000);
  const result = await inspect(home, `await detect.updateRolloutCache(); console.log(JSON.stringify(await detect.codexRunning()));`, undefined, `
    const { mock } = await import("bun:test");
    mock.module(${JSON.stringify(join(import.meta.dir, "../web/proc.ts"))}, () => ({ sh: async (args) =>
      args[0] === "ps" ? "101 01:00 ttys001 codex resume ${sid}\\n102 01:00 ttys002 codex\\n103 01:00 ?? codex app-server"
      : "p101\\nn/project\\np102\\nn/empty" }));
  `);
  expect(result).toHaveLength(2);
  expect(result.find((s: any) => s.pid === 101).account).toBe("lewis");
  expect(result.find((s: any) => s.pid === 102).account).toBeUndefined();
});

test("codexCommand は既定の環境を解除し、追加ホームのパスを引用する", async () => {
  const home = fixture();
  const extra = join(home, ".codex-le wis'$x");
  const result = await inspect(home, `
    const { codexCommand } = await import(${JSON.stringify(join(import.meta.dir, "../web/terminal.ts"))});
    console.log(JSON.stringify([codexCommand(), codexCommand("main"), codexCommand("unknown"), codexCommand("le wis'$x")]));
  `, extra);
  expect(result.slice(0, 3)).toEqual(Array(3).fill("env -u CODEX_HOME codex"));
  expect(result[3]).toBe(`CODEX_HOME='${extra.replace(/'/g, "'\\''")}' codex`);
  const proc = Bun.spawn(["/bin/sh", "-c", `codex() { printf '%s' "$CODEX_HOME"; }; ${result[3]}`], { stdout: "pipe" });
  expect(await new Response(proc.stdout).text()).toBe(extra);
  expect(await proc.exited).toBe(0);
});

test("スラッシュコマンドは全ホームを集め、同じ名前を一度だけ返す", async () => {
  const home = fixture();
  for (const account of [".codex", ".codex-lewis"]) {
    mkdirSync(join(home, account, "prompts"), { recursive: true });
    writeFileSync(join(home, account, "prompts", "shared.md"), "");
  }
  writeFileSync(join(home, ".codex-lewis", "prompts", "work.md"), "");
  const result = await inspect(home, 'console.log(JSON.stringify(logs.customCommands("codex", "")));', join(home, ".codex-lewis"));
  expect(result.map((c: string[]) => c[0])).toEqual(["/shared", "/work"]);
});

test("走査後に追加された古いログも拾い、削除されたログは候補から外す", async () => {
  const home = fixture();
  const old = rollout(home, ".codex", "moved", 2000);
  const result = await inspect(home, `
    const fs = await import("node:fs");
    await detect.updateRolloutCache();
    const dir = config.CODEX_HOMES[1].sessions;
    fs.mkdirSync(dir, { recursive: true });
    const path = dir + "/rollout-moved.jsonl";
    fs.writeFileSync(path, JSON.stringify({payload: {id: "moved", cwd: "/new"}}) + "\\n");
    fs.utimesSync(path, 1000, 1000);
    fs.unlinkSync(${JSON.stringify(old)});
    await detect.updateRolloutCache();
    console.log(JSON.stringify([...detect.rolloutEntries()]));
  `, join(home, ".codex-lewis"));
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ account: "lewis", cwd: "/new" });
});
