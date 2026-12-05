// トランスクリプトの参照・表示名・プロンプト解析と横断ログ検索を扱う。
// 検出キャッシュへの参照は起動側から登録し、検出処理との循環依存を避ける。
// ---------------------------------------------------------------- トランスクリプト解析は transcript.ts へ移設
import { readdirSync, statSync, openSync, readSync, closeSync } from "fs";
import { join } from "path";
import { forEachLineChunk, readHead } from "./transcript";
import { CLAUDE_CONFIG_DIRS, CODEX_HOMES, HOME } from "./config";
import { type PromptInfo, detectAskPrompt } from "./screen";
import { type SearchHit, type RolloutMeta } from "./types";
import { sh } from "./proc";

// サブエージェントのトランスクリプト: <projects>/<dir>/<sid>/subagents/agent-*.jsonl
export function claudeSubagentsDir(sid: string): string | null {
  const t = findClaudeTranscript(sid);
  return t ? t.replace(/\.jsonl$/, "") + "/subagents" : null;
}

export function listSubagents(sid: string): { id: string; name: string; mtime: number; active: boolean }[] {
  const dir = claudeSubagentsDir(sid);
  if (!dir) return [];
  const out: { id: string; name: string; mtime: number; active: boolean }[] = [];
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => /^agent-[A-Za-z0-9_-]+\.jsonl$/.test(f)); } catch { return []; }
  for (const f of files) {
    const p = join(dir, f);
    let st; try { st = statSync(p); } catch { continue; }
    const id = f.replace(/^agent-/, "").replace(/\.jsonl$/, "");
    // 先頭行(サブエージェントへの指示)から表示名を作る
    let name = id;
    try {
      const fd = openSync(p, "r");
      const buf = Buffer.alloc(65536);
      const n = readSync(fd, buf, 0, 65536, 0);
      closeSync(fd);
      const line = buf.toString("utf8", 0, n).split("\n")[0];
      const o = JSON.parse(line);
      const c = o?.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? (c.find((x: any) => x.type === "text")?.text ?? "") : "";
      if (text.trim()) name = text.trim().replace(/\s+/g, " ").slice(0, 60);
    } catch {}
    out.push({ id, name, mtime: st.mtimeMs, active: Date.now() - st.mtimeMs < 30_000 });
  }
  return out.sort((a, b) => a.mtime - b.mtime);
}

// トランスクリプトに実際に現れたパスかを確認する。SendUserFile の入力を
// 総当たりで見るのではなく、JSON 文字列としての出現を見れば十分
// (パスは JSON.stringify されて記録されるため)
const fileAllowCache = new Map<string, { mtime: number; ok: Set<string> }>();

export function fileAllowedBy(transcript: string, want: string): boolean {
  let st; try { st = statSync(transcript); } catch { return false; }
  const c = fileAllowCache.get(transcript);
  if (c && c.mtime === st.mtimeMs) return c.ok.has(want);
  const ok = new Set<string>();
  try {
    forEachLineChunk(transcript, 0, lines => {
      for (const line of lines) {
        if (!line.includes("SendUserFile")) continue;
        let o: any; try { o = JSON.parse(line); } catch { continue; }
        for (const b of (o?.message?.content ?? [])) {
          if (!b || b.name !== "SendUserFile") continue;
          const fs = b.input?.files;
          if (Array.isArray(fs)) for (const f of fs) if (typeof f === "string") ok.add(f);
        }
      }
    });
  } catch {}
  fileAllowCache.set(transcript, { mtime: st.mtimeMs, ok });
  return ok.has(want);
}

type ClaudeTranscript = { path: string; account: string; sid: string; mtime: number };

// 移動前のプロジェクトにも同じ sid が残るため、更新日時が新しい方を採用する。
export function claudeTranscripts(): ClaudeTranscript[] {
  const found = new Map<string, ClaudeTranscript>();
  for (const config of CLAUDE_CONFIG_DIRS) {
    let dirs: string[];
    try { dirs = readdirSync(config.projects); } catch { continue; }
    for (const d of dirs) {
      const dir = join(config.projects, d);
      let files: string[];
      try { files = readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const path = join(dir, f), sid = f.slice(0, -6);
        try {
          const st = statSync(path);
          if (!st.isFile()) continue;
          const prev = found.get(sid);
          if (!prev || st.mtimeMs > prev.mtime)
            found.set(sid, { path, sid, account: config.label, mtime: st.mtimeMs });
        } catch {}
      }
    }
  }
  return [...found.values()];
}

// 同じ処理内でパスとアカウントを引く場合は走査を共有する。次の処理では再確認する。
const transcriptLookup = new Map<string, { path: string; account: string } | null>();
function findClaudeTranscriptWithAccount(sid: string): { path: string; account: string } | null {
  if (!sid) return null;
  if (transcriptLookup.has(sid)) return transcriptLookup.get(sid)!;
  let best: ClaudeTranscript | null = null;
  for (const config of CLAUDE_CONFIG_DIRS) {
    let dirs: string[];
    try { dirs = readdirSync(config.projects); } catch { continue; }
    for (const d of dirs) {
      const path = join(config.projects, d, `${sid}.jsonl`);
      try {
        const st = statSync(path);
        if (st.isFile() && (!best || st.mtimeMs > best.mtime))
          best = { path, account: config.label, sid, mtime: st.mtimeMs };
      } catch {}
    }
  }
  transcriptLookup.set(sid, best);
  queueMicrotask(() => transcriptLookup.delete(sid));
  return best;
}

export function findClaudeTranscript(sid: string): string | null {
  return findClaudeTranscriptWithAccount(sid)?.path ?? null;
}

export function claudeAccountOf(sid: string): string | undefined {
  return findClaudeTranscriptWithAccount(sid)?.account;
}

// Claude アプリ(Remote Control 等)に出る表示名。トランスクリプトに
// {"type":"ai-title","aiTitle":"…"} として記録される。会話が進むと更新される
// ため、最後に現れたものを採用する。mtime が変わるまでは再走査しない。
const aiTitleCache = new Map<string, { mtime: number; title: string }>();

export function aiTitleOf(path: string): string {
  let st;
  try { st = statSync(path); } catch { return ""; }
  const c = aiTitleCache.get(path);
  if (c && c.mtime === st.mtimeMs) return c.title;
  let title = "";
  try {
    // ai-title 行はファイル末尾側に付くので、後ろから 512KB だけ見る。
    // 先頭が途中で切れても行単位で捨てるので問題ない。
    const TAIL = 512 * 1024;
    const start = Math.max(0, st.size - TAIL);
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(st.size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes('"ai-title"')) continue;
      try {
        const o = JSON.parse(line);
        if (o?.type === "ai-title" && typeof o.aiTitle === "string" && o.aiTitle.trim())
          title = o.aiTitle.trim();       // 最後に見つかったものが最新
      } catch {}
    }
  } catch {}
  aiTitleCache.set(path, { mtime: st.mtimeMs, title });
  return title;
}

// 未応答の AskUserQuestion をトランスクリプトから取る。画面解析より確実で
// description も取れるため、取れた場合はこちらを優先する。
// ai-title と同じく末尾だけ読み、mtime が変わらなければ再走査しない
const askCache = new Map<string, { mtime: number; prompt: PromptInfo | null; hint: string }>();

export function askPromptForSid(sid: string, screenHint?: string[]): PromptInfo | null {
  const path = findClaudeTranscript(sid);
  if (!path) return null;
  let st;
  try { st = statSync(path); } catch { return null; }
  // 同じファイルでも画面が別の質問に進めば結果が変わるため、ヒントもキーに含める
  const hintKey = (screenHint ?? []).join("|");
  const c = askCache.get(path);
  if (c && c.mtime === st.mtimeMs && c.hint === hintKey) return c.prompt;
  let prompt: PromptInfo | null = null;
  try {
    // 質問と応答は近接して現れるので末尾だけで足りる
    const TAIL = 512 * 1024;
    const start = Math.max(0, st.size - TAIL);
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(st.size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    prompt = detectAskPrompt(buf.toString("utf8").split("\n"), screenHint);
  } catch {}
  askCache.set(path, { mtime: st.mtimeMs, prompt, hint: hintKey });
  return prompt;
}

// sid だけ分かっている場合(実行中セッション)の表示名解決
export function aiTitleForSid(sid: string): string {
  const p = findClaudeTranscript(sid);
  return p ? aiTitleOf(p) : "";
}

export function claudeNameFor(sid: string, path: string): string {
  try {
    const head = readHead(path, 200_000);
    const s = head.match(/"type":"summary".*?"summary":"([^"]+)"/);
    if (s) return s[1].slice(0, 60);
  } catch {}
  return logDetection.historyPrompt(sid) || sid;
}

export async function searchLogs(q: string): Promise<SearchHit[]> {
  // 対象ファイル収集(claude 全プロジェクト + codex rollout、新しい順に最大400)
  const files: { path: string; agent: "claude" | "codex"; account?: string; sid: string; cwd: string; mtime: number }[] =
    claudeTranscripts().map(f => ({ ...f, agent: "claude", cwd: "" }));
  for (const m of logDetection.rolloutEntries())
    if (m.id) files.push({ path: m.path, agent: "codex", account: m.account, sid: m.id, cwd: m.cwd, mtime: m.mtime * 1000 });
  files.sort((a, b) => b.mtime - a.mtime);
  const targets = files.slice(0, 250);
  // grep -liF でヒットファイルを絞る(50件ずつ並列)
  const matched = new Set<string>();
  const chunks: typeof targets[] = [];
  for (let i = 0; i < targets.length; i += 50) chunks.push(targets.slice(i, i + 50));
  await Promise.all(chunks.map(async chunk => {
    const out = await sh(["grep", "-liF", q, ...chunk.map(f => f.path)]);
    for (const l of out.trim().split("\n")) if (l) matched.add(l);
  }));
  // 上位30件は grep で件数とスニペットだけ取る(全文パースは重い)
  const top = targets.filter(f => matched.has(f.path)).slice(0, 30);
  const hits: SearchHit[] = [];
  await Promise.all(top.map(async f => {
    const [cntOut, lineOut] = await Promise.all([
      sh(["grep", "-cF", "-m", "99", q, f.path]),
      sh(["grep", "-m1", "-F", q, f.path]),
    ]);
    const count = Number(cntOut.trim()) || 1;
    const idx = lineOut.indexOf(q);
    let snippet = idx >= 0 ? lineOut.slice(Math.max(0, idx - 80), idx + q.length + 120) : "";
    snippet = snippet.replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\t/g, " ");
    let cwd = f.cwd, name = "";
    if (f.agent === "claude") {
      try {
        const head = readHead(f.path, 200_000);
        cwd = head.match(/"cwd":"([^"]+)"/)?.[1] ?? "";
      } catch {}
      name = claudeNameFor(f.sid, f.path);
    } else {
      name = logDetection.codexNameFor(f.sid, f.path);
    }
    hits.push({ account: f.account, agent: f.agent, sid: f.sid, name, cwd, mtime: f.mtime, count, snippet });
  }));
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits;
}

// ---------------------------------------------------------------- スラッシュコマンド一覧
export const CLAUDE_SLASH: [string, string][] = [
  ["/clear", "コンテキストをクリア"], ["/compact", "会話を要約して圧縮"], ["/cost", "コスト・使用量を表示"],
  ["/status", "ステータス表示"], ["/model", "モデル切替"], ["/permissions", "権限設定"],
  ["/config", "設定を開く"], ["/agents", "エージェント管理"], ["/mcp", "MCPサーバー管理"],
  ["/memory", "メモリ(CLAUDE.md)編集"], ["/init", "CLAUDE.md を生成"], ["/resume", "セッション再開ピッカー"],
  ["/rewind", "巻き戻し"], ["/review", "コードレビュー"], ["/export", "会話をエクスポート"],
  ["/todos", "タスク一覧"], ["/hooks", "フック設定"], ["/statusline", "ステータスライン設定"],
  ["/add-dir", "作業ディレクトリ追加"], ["/vim", "vimモード切替"], ["/doctor", "診断"],
  ["/help", "ヘルプ"], ["/exit", "終了"],
];

export const CODEX_SLASH: [string, string][] = [
  ["/new", "新しい会話を開始"], ["/init", "AGENTS.md を生成"], ["/compact", "会話を圧縮"],
  ["/diff", "変更差分を表示"], ["/review", "コードレビュー"], ["/model", "モデル切替"],
  ["/approvals", "承認モード切替"], ["/mention", "ファイルをメンション"], ["/status", "ステータス表示"],
  ["/mcp", "MCPサーバー表示"], ["/undo", "直前の変更を取り消し"], ["/logout", "ログアウト"], ["/quit", "終了"],
];

// Antigravity CLI(agy)。実行ファイルの中で確認できたものだけ
export const AGY_SLASH: [string, string][] = [
  ["/clear", "会話をクリア"], ["/permissions", "権限設定"], ["/usage", "使用量・上限を表示"],
];

export function customCommands(agent: string, cwd: string): [string, string][] {
  const out: [string, string][] = [];
  if (agent === "agy") return out;   // agy のカスタムコマンドの置き場所は未対応
  const dirs = agent === "codex"
    ? CODEX_HOMES.map(h => h.prompts)
    : [join(HOME, ".claude", "commands"), cwd ? join(cwd, ".claude", "commands") : ""];
  for (const d of dirs) {
    if (!d) continue;
    try {
      for (const f of readdirSync(d)) {
        if (!f.endsWith(".md")) continue;
        const name = `/${f.replace(/\.md$/, "")}`;
        if (!out.some(c => c[0] === name)) out.push([name, "カスタムコマンド"]);
      }
    } catch {}
  }
  return out;
}

type LogDetection = {
  rolloutEntries: () => IterableIterator<RolloutMeta>;
  codexNameFor: (sid: string, path?: string) => string;
  historyPrompt: (sid: string) => string;
};
let logDetection: LogDetection;

export function configureLogDetection(dependencies: LogDetection) {
  logDetection = dependencies;
}
