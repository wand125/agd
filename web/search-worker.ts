// 検索インデックス・全文検索・LLM要約を担う Worker スレッド。
// SQLite の同期操作や巨大トランスクリプトのパースをメインスレッド(HTTP/ポーリング)から
// 完全に隔離する。メインとはメッセージでやりとりする:
//   受信: {type:"reindex", targets} / {type:"search", id, q} /
//         {type:"summarize", key, path, agent, force, backend}
//   送信: {type:"ready"} {type:"progress", done, total} {type:"searchResult", id, hits}
//         {type:"summariesAll", list} {type:"summary", key, text} {type:"log", msg}
import { Database } from "bun:sqlite";
import { statSync, rmSync, mkdirSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { forEachLineChunk, parseClaudeLines, parseCodexLines, readTranscript, type LogEntry } from "./transcript";
import { runSummary, SUMMARY_BACKENDS, type SummaryBackend } from "./summarizer";
import type { Agent } from "./types";

declare const self: Worker;

const HOME = homedir();
const DB_PATH = join(HOME, ".cache", "agd", "search.db");
const INDEX_TEXT_CAP = 2000;
// 上限は「壊れた肥大」の安全弁。14 日分で 300MB 弱になる環境では 300 だと
// 作り直し直後に再び上限に触れて、起動のたびに全再構築が走る。DB の大きさは
// ディスクにしか効かない(ページキャッシュは数 MB)ので、上限は緩めでよい
const MAX_DB_MB = Number(process.env.AGD_INDEX_MAX_MB || 1000);

// ---- 置き場所の確保。~/.cache は外部ツールに丸ごと消されることがあるため毎回作る ----
try { mkdirSync(join(HOME, ".cache", "agd"), { recursive: true }); } catch {}

// ---- サイズガード: 上限超過なら作り直し(開く前にチェック) ----
try {
  const st = statSync(DB_PATH);
  if (st.size > MAX_DB_MB * 1048576) {
    for (const suf of ["", "-wal", "-shm"]) { try { rmSync(DB_PATH + suf); } catch {} }
    postMessage({ type: "log", msg: `search.db が ${Math.round(st.size / 1048576)}MB に達したため作り直します(上限 ${MAX_DB_MB}MB)` });
  }
} catch {}

const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA synchronous = NORMAL");
// 期限切れファイルを削除しても、空きページが残るだけでファイルは縮まない。
// 14 日窓では削除と追加が同じ量で釣り合うはずなのに、空きページの分だけ
// 肥大して上限に達し、全再構築(2GB のログを読み直す)が周期的に走っていた。
// incremental にしておき、削除のあとに空きページを返す
try {
  const mode = (db.query("PRAGMA auto_vacuum").get() as any)?.auto_vacuum;
  if (mode !== 2) {
    db.run("PRAGMA auto_vacuum = INCREMENTAL");
    db.run("VACUUM");   // 既存 DB は VACUUM で初めて設定が効く。作り直し直後は一瞬
  }
} catch {}
db.run(`CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, offset INTEGER, agent TEXT, sid TEXT)`);
db.run(`CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, idx INTEGER, role TEXT, ts TEXT, text TEXT)`);
db.run(`CREATE INDEX IF NOT EXISTS entries_path ON entries(path)`);
db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(text, content='entries', content_rowid='id', tokenize='trigram')`);
db.run(`CREATE TABLE IF NOT EXISTS summaries (key TEXT PRIMARY KEY, entry_count INTEGER, text TEXT, updated_at INTEGER)`);

type IndexTarget = { path: string; agent: Agent; sid: string; mtime: number };
let indexReady = false;

// FTS の 'rebuild' は全テーブル同期再構築で長時間ブロックするため使用禁止。
// ファイル単位で entries と FTS 行を対で削除する。
function dropFileFromIndex(path: string) {
  const rows = db.query(`SELECT id, text FROM entries WHERE path = ?`).all(path) as { id: number; text: string }[];
  if (!rows.length) return;
  const delF = db.prepare(`INSERT INTO entries_fts(entries_fts, rowid, text) VALUES('delete', ?, ?)`);
  const tx = db.transaction(() => {
    for (const r of rows) delF.run(r.id, r.text);
    db.run(`DELETE FROM entries WHERE path = ?`, [path]);
  });
  tx();
}

// agy の会話は SQLite の中にあり、行単位の追記読みができない。会話は小さいので、
// 更新時刻(offset 欄に入れておく)が変わったら丸ごと入れ直す
function indexAgy(t: IndexTarget) {
  const row = db.query(`SELECT offset FROM files WHERE path = ?`).get(t.path) as { offset: number } | null;
  const stamp = Math.floor(t.mtime);
  if (row?.offset === stamp) return;
  try {
    const parsed = readTranscript(t.path, "agy");
    dropFileFromIndex(t.path);
    const insE = db.prepare(`INSERT INTO entries(path, idx, role, ts, text) VALUES(?, ?, ?, ?, ?)`);
    const insF = db.prepare(`INSERT INTO entries_fts(rowid, text) VALUES(?, ?)`);
    db.transaction(() => {
      parsed.forEach((e, i) => {
        const text = e.text.slice(0, INDEX_TEXT_CAP);
        const r = insE.run(t.path, i, e.role, e.ts ?? "", text);
        insF.run(Number(r.lastInsertRowid), text);
      });
      db.run(`INSERT INTO files(path, offset, agent, sid) VALUES(?, ?, ?, ?)
              ON CONFLICT(path) DO UPDATE SET offset = excluded.offset`, [t.path, stamp, t.agent, t.sid]);
    })();
  } catch {}
}

function indexFile(t: IndexTarget) {
  if (t.agent === "agy") return indexAgy(t);
  let st;
  try { st = statSync(t.path); } catch { return; }
  const row = db.query(`SELECT offset FROM files WHERE path = ?`).get(t.path) as { offset: number } | null;
  let offset = row?.offset ?? 0;
  if (st.size < offset) { dropFileFromIndex(t.path); offset = 0; }
  if (st.size <= offset) {
    db.run(`INSERT INTO files(path, offset, agent, sid) VALUES(?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET offset = excluded.offset`, [t.path, offset, t.agent, t.sid]);
    return;
  }
  try {
    let nextIdx = (db.query(`SELECT COALESCE(MAX(idx) + 1, 0) AS n FROM entries WHERE path = ?`).get(t.path) as any).n;
    const insE = db.prepare(`INSERT INTO entries(path, idx, role, ts, text) VALUES(?, ?, ?, ?, ?)`);
    const insF = db.prepare(`INSERT INTO entries_fts(rowid, text) VALUES(?, ?)`);
    // parsed をファイル全体ぶん保持しないよう、チャンクごとにパースして確定する。
    const nextOffset = forEachLineChunk(t.path, offset, lines => {
      const parsed = t.agent === "claude" ? parseClaudeLines(lines) : parseCodexLines(lines);
      const tx = db.transaction(() => {
        for (const e of parsed) {
          const text = e.text.slice(0, INDEX_TEXT_CAP);
          const r = insE.run(t.path, nextIdx++, e.role, e.ts ?? "", text);
          insF.run(Number(r.lastInsertRowid), text);
        }
      });
      tx();
    });
    // 全チャンク成功後だけ進捗を記録し、途中失敗時は次回に同じ位置からやり直す。
    db.run(`INSERT INTO files(path, offset, agent, sid) VALUES(?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET offset = excluded.offset`, [t.path, nextOffset, t.agent, t.sid]);
  } catch {}
}

let reindexing = false;
async function reindex(targets: IndexTarget[]) {
  if (reindexing) return;
  reindexing = true;
  try {
    const keep = new Set(targets.map(t => t.path));
    const stale = db.query(`SELECT path FROM files`).all() as { path: string }[];
    let dropped = 0;
    for (const r of stale) if (!keep.has(r.path)) {
      dropFileFromIndex(r.path);
      db.run(`DELETE FROM files WHERE path = ?`, [r.path]);
      dropped++;
      await Bun.sleep(1);  // 検索リクエストの割り込みを許す
    }
    if (dropped) { try { db.run("PRAGMA incremental_vacuum"); } catch {} }
    let done = 0;
    for (const t of targets) {
      indexFile(t);
      done++;
      if (done % 10 === 0) postMessage({ type: "progress", done, total: targets.length });
      await Bun.sleep(1);
    }
    if (!indexReady) {
      indexReady = true;
      postMessage({ type: "ready", files: targets.length });
    }
  } catch (err: any) {
    // DB が外部から消される等の I/O エラーで Worker ごと落とさない。次回の
    // reindex で作り直しを試みる(ディレクトリ再作成込み)。
    postMessage({ type: "log", msg: `reindex 失敗: ${err?.message ?? err}` });
    try { mkdirSync(join(HOME, ".cache", "agd"), { recursive: true }); } catch {}
  } finally { reindexing = false; }
}

function searchIndex(q: string): { path: string; agent: string; sid: string; mtime: number; count: number; snippet: string }[] {
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const useFts = words.every(w => [...w].length >= 3);
  let rows: { path: string; idx: number; text: string }[];
  if (useFts) {
    const match = words.map(w => `"${w.replaceAll(`"`, `""`)}"`).join(" AND ");
    rows = db.query(
      `SELECT e.path AS path, e.idx AS idx, e.text AS text
       FROM entries_fts f JOIN entries e ON e.id = f.rowid
       WHERE entries_fts MATCH ? ORDER BY e.id DESC LIMIT 800`).all(match) as any;
  } else {
    const conds = words.map(() => `text LIKE ? ESCAPE '\\'`).join(" AND ");
    const args = words.map(w => `%${w.replace(/[%_\\]/g, m => "\\" + m)}%`);
    rows = db.query(
      `SELECT path, idx, text FROM entries WHERE ${conds} ORDER BY id DESC LIMIT 800`).all(...args) as any;
  }
  const byPath = new Map<string, { count: number; first: { idx: number; text: string } }>();
  for (const r of rows) {
    const g = byPath.get(r.path);
    if (g) g.count++;
    else byPath.set(r.path, { count: 1, first: { idx: r.idx, text: r.text } });
  }
  const out: { path: string; agent: string; sid: string; mtime: number; count: number; snippet: string }[] = [];
  for (const [path, g] of byPath) {
    if (out.length >= 30) break;
    const meta = db.query(`SELECT agent, sid FROM files WHERE path = ?`).get(path) as { agent: string; sid: string } | null;
    if (!meta) continue;
    let mtime = 0;
    try { mtime = statSync(path).mtimeMs; } catch {}
    const lower = g.first.text.toLowerCase();
    const pos = lower.indexOf(words[0].toLowerCase());
    const snippet = g.first.text.slice(Math.max(0, pos - 60), (pos < 0 ? 0 : pos) + words[0].length + 120).replace(/\n/g, " ");
    out.push({ path, agent: meta.agent, sid: meta.sid, mtime, count: g.count, snippet });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// ---- LLM 1行要約。直列キュー ----
// 要約は検索用 DB とは別のファイルに置く。検索用 DB は大きさの上限を超えると
// 起動時に丸ごと作り直すので、同じファイルだと要約まで消えていた(2026-12-02)
const SUM_DB_PATH = join(HOME, ".cache", "agd", "summaries.db");
const sumDb = new Database(SUM_DB_PATH);
sumDb.run("PRAGMA journal_mode = WAL");
sumDb.run(`CREATE TABLE IF NOT EXISTS summaries (key TEXT PRIMARY KEY, entry_count INTEGER, text TEXT, updated_at INTEGER)`);
// 以前の置き場所(search.db)に残っている要約を引き継ぐ。新しい側にあるものは上書きしない
try {
  const old = db.query(`SELECT key, entry_count, text, updated_at FROM summaries`).all() as any[];
  const ins = sumDb.prepare(`INSERT OR IGNORE INTO summaries(key, entry_count, text, updated_at) VALUES(?, ?, ?, ?)`);
  sumDb.transaction(() => { for (const r of old) ins.run(r.key, r.entry_count, r.text, r.updated_at); })();
  if (old.length) db.run(`DELETE FROM summaries`);
} catch {}

const summaries = new Map<string, { entryCount: number; text: string }>();
for (const r of sumDb.query(`SELECT key, entry_count, text FROM summaries`).all() as any[])
  summaries.set(r.key, { entryCount: r.entry_count, text: r.text });
postMessage({ type: "summariesAll", list: [...summaries.entries()].map(([key, v]) => ({ key, text: v.text })) });

type SumJob = { key: string; path: string; agent: Agent; force: boolean; backend: SummaryBackend };
const sumQueue: SumJob[] = [];
const sumQueued = new Set<string>();
let sumRunning = false;

async function runSumQueue() {
  if (sumRunning) return;
  sumRunning = true;
  try {
    while (sumQueue.length) {
      const job = sumQueue.shift()!;
      sumQueued.delete(job.key);
      try { await summarizeOne(job); } catch {}
      await Bun.sleep(500);
    }
  } finally { sumRunning = false; }
}

async function summarizeOne(job: SumJob) {
  const entries = readTranscript(job.path, job.agent);
  if (!entries.length) return;
  const prev = summaries.get(job.key);
  const from = prev ? prev.entryCount : Math.max(0, entries.length - 40);
  const fresh = entries.slice(from).slice(-40);
  if (!job.force && prev && fresh.length < 3) return;  // 目立った進展なし
  const body = fresh.map(e => {
    const label = e.role === "tool_use" ? `tool:${e.title}` : e.role;
    return `[${label}] ${e.text.slice(0, 400)}`;
  }).join("\n").slice(0, 12_000);
  const prompt = `あなたはAIコーディングエージェントのセッション監視ダッシュボードの要約器です。
前回までの要約: ${prev?.text ?? "(なし)"}
--- 新しいログ(抜粋) ---
${body}
---
現在の状況を日本語1行(60字以内)で要約してください。何の作業をしていて、直近の結果・エラー・確認待ち事項があれば含めること。出力は要約文のみ。`;
  const out = await runSummary(job.backend, prompt);
  if (!out || out.length > 200) return;
  const text = out.split("\n")[0];
  summaries.set(job.key, { entryCount: entries.length, text });
  sumDb.run(`INSERT INTO summaries(key, entry_count, text, updated_at) VALUES(?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET entry_count = excluded.entry_count, text = excluded.text, updated_at = excluded.updated_at`,
    [job.key, entries.length, text, Date.now()]);
  postMessage({ type: "summary", key: job.key, text });
}

// ---- メッセージディスパッチ ----
self.onmessage = (e: MessageEvent) => {
  const m = e.data;
  // どのハンドラで例外が出ても Worker を落とさない。落ちるとメイン側の
  // postMessage が毎ポーリング例外になり、ダッシュボード全体が止まる。
  try {
    if (m.type === "reindex") void reindex(m.targets);
    else if (m.type === "search") postMessage({ type: "searchResult", id: m.id, hits: searchIndex(m.q) });
    else if (m.type === "summarize") {
      if (sumQueued.has(m.key)) return;
      sumQueued.add(m.key);
      sumQueue.push({ key: m.key, path: m.path, agent: m.agent, force: !!m.force, backend: SUMMARY_BACKENDS.includes(m.backend) ? m.backend : "claude" });
      void runSumQueue();
    }
  } catch (err: any) {
    postMessage({ type: "log", msg: `worker ${m?.type} 失敗: ${err?.message ?? err}` });
    if (m?.type === "search") postMessage({ type: "searchResult", id: m.id, hits: null });
  }
};
