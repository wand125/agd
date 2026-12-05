// Antigravity CLI(agy)の会話を読む。
//
// agy は会話ごとの SQLite(conversations/<id>.db)に protobuf で手順を保存していて、
// そのままでは読めない。代わりに一覧用の conversation_summaries.db を読む:
//   - conversation_summaries: 会話の題名・状態・作業フォルダ・更新時刻
//   - conversations_fts     : 検索用に、ユーザーとエージェントの発言の本文を
//                             手順ごとの区切り位置(UTF-8 のバイト位置)付きで持つ
// ここから「誰が何を言ったか」を発言ごとに組み立てる(道具の呼び出しは含まれない)。
// agy が書き込み中でも壊さないよう、読み取り専用で開き、ファイルが変わったときだけ読み直す。
import { Database } from "bun:sqlite";
import { statSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { LogEntry } from "./transcript";

export const agyHome = () => process.env.AGD_AGY_HOME || join(homedir(), ".gemini", "antigravity-cli");
export const agySummaryDb = () => join(agyHome(), "conversation_summaries.db");

// 一覧・検索で使う仮想パス。readTranscript(path, "agy") はここから id を取り出す
export const agyVirtualPath = (id: string) => `${agySummaryDb()}#${id}`;
export const agyIdFromPath = (path: string) => path.slice(path.lastIndexOf("#") + 1);

export type AgyConversation = {
  id: string;
  title: string;
  cwd: string;
  status: string;       // CASCADE_RUN_STATUS_IDLE / RUNNING など
  busy: boolean;
  mtime: number;        // 最終更新(秒)
  lastInput: number;    // 最後にユーザーが入力した時刻(秒)。無ければ 0
  steps: number;
};

// "2026-12-02 05:52:33.463975+00:00" 形式。0001-01-01 は「無し」
export function parseAgyTime(v: unknown): number {
  if (typeof v !== "string" || !v || v.startsWith("0001-")) return 0;
  const t = Date.parse(v.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(t) ? t / 1000 : 0;
}

export function cwdFromUris(raw: unknown): string {
  try {
    const list = JSON.parse(String(raw ?? "[]"));
    const u = Array.isArray(list) ? list.find((x: unknown) => typeof x === "string" && x.startsWith("file://")) : undefined;
    return u ? decodeURIComponent(new URL(u).pathname).replace(/\/+$/, "") : "";
  } catch { return ""; }
}

let cache: { mtime: number; size: number; list: AgyConversation[] } | null = null;

function open(): Database | null {
  try { return new Database(agySummaryDb(), { readonly: true }); } catch { return null; }
}

function dbStamp(): { mtime: number; size: number } | null {
  // WAL に書かれている間は本体の mtime が変わらないので、-wal も見る
  try {
    const a = statSync(agySummaryDb());
    let w = { mtimeMs: 0, size: 0 };
    try { w = statSync(agySummaryDb() + "-wal"); } catch {}
    return { mtime: Math.max(a.mtimeMs, w.mtimeMs), size: a.size + w.size };
  } catch { return null; }
}

// CLI の会話だけ(同じ場所に Antigravity アプリ側の会話も載ることがある)。新しい順
export function agyConversations(): AgyConversation[] {
  const st = dbStamp();
  if (!st) return [];
  if (cache && cache.mtime === st.mtime && cache.size === st.size) return cache.list;
  const db = open();
  if (!db) return cache?.list ?? [];
  try {
    const rows = db.query(`SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time,
        last_user_input_time, not_fully_idle, killed, step_count, app_data_dir, nesting_depth
      FROM conversation_summaries`).all() as any[];
    const list = rows
      .filter(r => (r.app_data_dir || "antigravity-cli") === "antigravity-cli" && !(r.nesting_depth > 0) && !Number(r.killed))
      .map(r => ({
        id: String(r.conversation_id),
        title: String(r.title || r.preview || "").trim(),
        cwd: cwdFromUris(r.workspace_uris),
        status: String(r.status || ""),
        busy: /RUNNING/.test(String(r.status || "")) || !!Number(r.not_fully_idle),
        mtime: parseAgyTime(r.last_modified_time),
        lastInput: parseAgyTime(r.last_user_input_time),
        steps: Number(r.step_count) || 0,
      }))
      .sort((a, b) => b.mtime - a.mtime);
    cache = { ...st, list };
    return list;
  } catch { return cache?.list ?? []; }
  finally { db.close(); }
}

export const agyConversationById = (id: string) => agyConversations().find(c => c.id === id);

// プロセスの作業フォルダと開始時刻から、そのプロセスの会話を推定する。
// 開始後に入力のあった同じフォルダの会話のうち、いちばん新しいもの(使用中のものは除く)
export function agyByCwd(cwd: string, startedAt: number, exclude: Set<string> = new Set()): AgyConversation | undefined {
  return agyConversations().find(c => c.cwd === cwd && !exclude.has(c.id)
    && Math.max(c.lastInput, c.mtime) >= startedAt - 5);
}

export function agyNameFor(id: string): string {
  return agyConversationById(id)?.title || id.slice(0, 8);
}

// FTS の列は文字列で入ることもバイト列(BLOB)で入ることもある(実測で区切り位置は BLOB)
const asText = (v: unknown) => v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : String(v ?? "");

// 区切り位置 [[手順番号, バイト位置], …] で本文を手順ごとに切り分ける。
// 本文は手順を "\n" でつないだもの(道具だけの手順は空文字になる)
export function splitBySteps(body: unknown, offsetsJson: unknown): { step: number; text: string }[] {
  let offs: [number, number][];
  try { offs = JSON.parse(asText(offsetsJson) || "[]"); } catch { return []; }
  if (!Array.isArray(offs) || !offs.length) return [];
  const buf = body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(asText(body), "utf8");
  return offs.map(([step, start], i) => {
    const end = i + 1 < offs.length ? offs[i + 1][1] - 1 : buf.length;
    return { step, text: buf.subarray(start, Math.max(start, end)).toString("utf8").trim() };
  });
}

export function readAgyTranscript(id: string): LogEntry[] {
  const db = open();
  if (!db) return [];
  try {
    const rows = db.query(`SELECT chunk_index, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets
      FROM conversations_fts WHERE conversation_id = ? AND CAST(chunk_index AS INTEGER) >= 0`).all(id) as any[];
    rows.sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index));
    const steps: { step: number; role: string; text: string }[] = [];
    for (const r of rows) {
      for (const u of splitBySteps(r.user_body, r.user_step_byte_offsets)) steps.push({ ...u, role: "user" });
      for (const a of splitBySteps(r.agent_body, r.agent_step_byte_offsets)) steps.push({ ...a, role: "assistant" });
    }
    steps.sort((a, b) => a.step - b.step || (a.role === "user" ? -1 : 1));
    return steps.filter(s => s.text).map(s => ({ role: s.role, text: s.text }));
  } catch { return []; }
  finally { db.close(); }
}

// ---- 実行中のプロセス ----
// ps -axo pid=,etime=,tty=,command= の 1 行から agy の対話プロセスを拾う。
// 一発実行(-p)や管理用のサブコマンドは対象外
const AGY_SUBCOMMANDS = /^(acp|agent|agents|changelog|conversations|help|install|mcp|mic-serve|models|plugin|plugins|remote-control|update)$/;

export function parseAgyProcess(argv: string[]): { conversation?: string } | null {
  if (!argv.length || !/(^|\/)agy$/.test(argv[0])) return null;
  const args = argv.slice(1);
  if (args[0] && AGY_SUBCOMMANDS.test(args[0])) return null;
  if (args.some(a => a === "-p" || a === "--print" || a === "--prompt" || a.startsWith("--print=") || a.startsWith("--prompt="))) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = a.match(/^--(?:conversation|resume)=(.+)$/);
    if (m) return { conversation: m[1] };
    if ((a === "--conversation" || a === "--resume" || a === "-r") && args[i + 1]) return { conversation: args[i + 1] };
  }
  return {};
}
