// 検索・要約 Worker との通信、要求の待ち合わせと再起動を管理する。
// Worker と再索引タイマーは startIndexer の明示呼び出しで開始する。
import { resolveBackend } from "./summarizer";
import { type IndexTarget, type SearchHit, type Agent } from "./types";
import { INDEX_DAYS, getConfig } from "./config";
import { rolloutEntries, rolloutById, codexNameFor, transcriptPathFor } from "./detect";
import { agyConversations, agyConversationById, agyNameFor, agyVirtualPath } from "./agy";
import { claudeTranscripts, claudeAccountOf, findClaudeTranscript, claudeNameFor } from "./logs";
import { readHead } from "./transcript";

function indexTargets(): IndexTarget[] {
  const cutoff = Date.now() - INDEX_DAYS * 86400_000;
  const out: IndexTarget[] = claudeTranscripts().filter(f => f.mtime > cutoff)
    .map(f => ({ ...f, agent: "claude" }));
  for (const m of rolloutEntries())
    if (m.id && m.mtime * 1000 > cutoff) out.push({ path: m.path, agent: "codex", account: m.account, sid: m.id, mtime: m.mtime * 1000 });
  // agy の会話は SQLite の中。仮想パスで渡し、Worker は更新時刻が変わったら読み直す
  for (const c of agyConversations())
    if (c.mtime * 1000 > cutoff) out.push({ path: agyVirtualPath(c.id), agent: "agy", sid: c.id, mtime: c.mtime * 1000 });
  return out.sort((a, b) => b.mtime - a.mtime);
}

export const baseKey = (k: string) => k.split("#")[0];

const summariesMap = new Map<string, string>();

let workerReady = false;

let workerProgress = { done: 0, total: 0 };

const searchPending = new Map<number, (hits: any[] | null) => void>();

let searchSeq = 0;

// Worker は死にうる(DB の I/O エラー等)。死んだまま放置すると要約・検索が
// 永久に止まり、postMessage が毎ポーリング例外になるので、自動で作り直す。
let searchWorker: Worker;

let workerDeadAt = 0;

function spawnWorker() {
  const w = new Worker(new URL("./search-worker.ts", import.meta.url).href);
  w.onmessage = (e: MessageEvent) => {
    const m = e.data;
    if (m.type === "ready") { workerReady = true; console.log(`search index ready: ${m.files} files`); }
    else if (m.type === "progress") workerProgress = { done: m.done, total: m.total };
    else if (m.type === "summariesAll") { for (const s of m.list) summariesMap.set(s.key, s.text); }
    else if (m.type === "summary") summariesMap.set(m.key, m.text);
    else if (m.type === "searchResult") { searchPending.get(m.id)?.(m.hits); searchPending.delete(m.id); }
    else if (m.type === "log") console.log("worker:", m.msg);
  };
  w.onerror = (e: any) => { console.error("worker error:", e?.message ?? e); markWorkerDead(); };
  const anyW = w as any;
  if (typeof anyW.addEventListener === "function")
    anyW.addEventListener("close", () => markWorkerDead());
  searchWorker = w;
}

function markWorkerDead() {
  if (workerDeadAt) return;           // 再起動待ちの間は多重に走らせない
  workerDeadAt = Date.now();
  workerReady = false;
  for (const [id, res] of searchPending) { res(null); searchPending.delete(id); }
  // 即再起動すると死因(DB破損など)を繰り返すだけなので少し待つ
  setTimeout(() => {
    workerDeadAt = 0;
    console.log("search worker を再起動します");
    spawnWorker();
    sendReindex();
  }, 30_000);
}

// postMessage が「terminated」で投げたら死亡確定として再起動を仕掛ける
function workerPost(msg: unknown): boolean {
  try { searchWorker.postMessage(msg); return true; }
  catch { markWorkerDead(); return false; }
}

function sendReindex() { workerPost({ type: "reindex", targets: indexTargets() }); }

export function workerSearch(q: string): Promise<any[] | null> {
  return new Promise(res => {
    const id = ++searchSeq;
    searchPending.set(id, res);
    if (!workerPost({ type: "search", id, q })) { searchPending.delete(id); return res(null); }
    setTimeout(() => { if (searchPending.delete(id)) res(null); }, 15_000);
  });
}

// 要約リクエスト。throttled=true(起動時の埋め合わせ)は10分に1回まで
const sumAttempted = new Map<string, number>();

export function requestSummary(key: string, force = false, throttled = false) {
  if (getConfig().summarize === false) return;
  const k = baseKey(key);
  if (/^(claude|codex):pid:/.test(k)) return;
  if (throttled && !force && Date.now() - (sumAttempted.get(k) ?? 0) < 10 * 60_000) return;
  sumAttempted.set(k, Date.now());
  const [agent, sid] = k.split(":") as [Agent, string];
  if (!sid) return;
  const path = transcriptPathFor(agent, sid);
  if (path) workerPost({ type: "summarize", key: k, path, agent, force, backend: resolveBackend(getConfig().summarizeBackend) });
}

// Worker の生ヒットに名前・cwd を付与(メイン側のメタ情報を使う)
export function enrichHits(raw: { path: string; agent: string; sid: string; mtime: number; count: number; snippet: string }[]): SearchHit[] {
  return raw.map(h => {
    let cwd = "", name = "";
    if (h.agent === "claude") {
      try { cwd = readHead(h.path, 200_000).match(/"cwd":"([^"]+)"/)?.[1] ?? ""; } catch {}
      name = claudeNameFor(h.sid, h.path);
    } else if (h.agent === "agy") {
      cwd = agyConversationById(h.sid)?.cwd ?? "";
      name = agyNameFor(h.sid);
    } else {
      cwd = rolloutById(h.sid)?.cwd ?? "";
      name = codexNameFor(h.sid, h.path);
    }
    return { account: h.agent === "claude" ? claudeAccountOf(h.sid) : h.agent === "agy" ? undefined : rolloutById(h.sid)?.account, agent: h.agent, sid: h.sid, name, cwd, mtime: h.mtime, count: h.count, snippet: h.snippet };
  });
}

export function startIndexer() {
  spawnWorker();
  setTimeout(sendReindex, 3000);
  setInterval(sendReindex, 5 * 60_000);
}

export function summaryFor(key: string) { return summariesMap.get(key); }
export function hasSummary(key: string) { return summariesMap.has(key); }
export function isWorkerReady() { return workerReady; }
export function getWorkerProgress() { return workerProgress; }
