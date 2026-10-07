// 全画面 TUI のカード補完。
//
// Claude Code を "tui": "fullscreen" で動かすと代替画面に描かれるため、tmux の
// スクロールバックに何も残らない。capture-pane で取れるのはペインの高さ(agd が
// 立てたセッションは attach 中のクライアントに合わせて 24 行前後まで縮む)だけで、
// それより長い応答はカード上で先頭が欠ける。画面に応答の先頭が見えていない
// ときだけ、トランスクリプトから最終応答の全文を取り出してカードに添える。
import { statSync } from "fs";
import { forEachLineChunk, parseClaudeLines, lastAssistantReply, type LogEntry } from "./transcript";
import { findClaudeTranscript } from "./logs";

// 末尾だけ読めば直近のターンは拾える。全体を読むと長いセッションでは毎周期数十 MB になる
const TAIL_BYTES = 512 * 1024;
// WebSocket のスナップショットに毎周期載るので上限を設ける
export const REPLY_CAP = 30_000;

const pathCache = new Map<string, string | null>();
const replyCache = new Map<string, { mtime: number; size: number; reply?: string }>();

function transcriptPath(sid: string): string | null {
  if (!sid) return null;
  let p = pathCache.get(sid);
  if (p === undefined || (p && !safeStat(p))) {
    p = findClaudeTranscript(sid);
    pathCache.set(sid, p);
  }
  return p;
}

function safeStat(p: string) {
  try { return statSync(p); } catch { return null; }
}

function readLastReply(sid: string): string | undefined {
  const path = transcriptPath(sid);
  if (!path) return undefined;
  const st = safeStat(path);
  if (!st) return undefined;
  const c = replyCache.get(sid);
  if (c && c.mtime === st.mtimeMs && c.size === st.size) return c.reply;
  const entries: LogEntry[] = [];
  // 途中から読むと先頭行は断片になるが、JSON として壊れているので parse で捨てられる
  try { forEachLineChunk(path, Math.max(0, st.size - TAIL_BYTES), lines => parseClaudeLines(lines, entries)); } catch {}
  const reply = lastAssistantReply(entries);
  replyCache.set(sid, { mtime: st.mtimeMs, size: st.size, reply });
  return reply;
}

// 画面と応答を突き合わせるための正規化。画面は ANSI 付きで、TUI は Markdown の
// 記号(**, `, # など)を描かずに装飾するので、記号と空白を落として比べる
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
function norm(s: string) {
  return s.replace(ANSI, "").replace(/[\s*_`#>|\-•●⎿│┃]/g, "");
}

// 応答の先頭が画面に見えていれば、カードの画面だけで足りる
export function replyHeadVisible(reply: string, screen: string): boolean {
  const first = reply.split("\n").map(norm).find(l => l.length > 0);
  if (!first) return true;
  return norm(screen).includes(first.slice(0, 24));
}

// 全画面 TUI で画面に収まっていない最終応答を返す。収まっていれば undefined
export function fullscreenReply(sid: string, screen: string | undefined): string | undefined {
  const reply = readLastReply(sid);
  if (!reply) return undefined;
  if (screen && replyHeadVisible(reply, screen)) return undefined;
  return reply.length > REPLY_CAP ? reply.slice(0, REPLY_CAP) + "\n…" : reply;
}

// 終了したセッションのキャッシュを捨てる
export function pruneReplyCache(liveSids: Set<string>) {
  for (const k of replyCache.keys()) if (!liveSids.has(k)) replyCache.delete(k);
  for (const k of pathCache.keys()) if (!liveSids.has(k)) pathCache.delete(k);
}
