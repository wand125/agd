// agd web — AI Agent Session Dashboard server (Bun)
// 実行中の Claude Code / Codex セッションの一覧・ライブ画面・ログ閲覧・入力送信・通知を
// ブラウザに提供する。起動: bun run server.ts (デフォルト http://localhost:8787)
import { rolloutEntries, codexNameFor, historyPrompt, rolloutById, psSnapshot, updateRolloutCache, loadCodexNames, claudeRunning, codexRunning, assignStableKeys, claudeRecent, codexRecent, fixZombieBusy, applyPrompts, gitInfo, refreshClaudeRunning } from "./detect";
import { configureLogDetection, findClaudeTranscript, claudeNameFor, fileAllowedBy, searchLogs, CODEX_SLASH, CLAUDE_SLASH, customCommands, claudeSubagentsDir, listSubagents } from "./logs";
import { startItermHelper, captureScreens, isTtyStalled, tmuxTargetForTty, sshHostName, tmuxBin, sendKeysToTty, sendKeyToTty, openNew, sendToTty, closeTty, focusTty, openRemoteAttach, openResume } from "./terminal";
import { sh, osascript } from "./proc";
import { CLAUDE_PROJECTS, loadConfig, PORT, INDEX_DAYS, getConfig, HOME, POLL_MS, BIND, TOKEN, READONLY, saveConfig } from "./config";
import { type Session, type SearchHit, type IndexTarget, type Snapshot, type RemoteSession, type SshAttach, type StatusChange } from "./types";
import { readdirSync, statSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { readHead, readTranscript, truncateEntry } from "./transcript";
import { detectPrompt } from "./screen";
import { remoteSessions, remoteCapture, remoteSend, remoteKey, remoteClose, remotePing, remoteNew, remoteResume, syncRemoteTranscript, remoteSelectPane, type RemoteHost } from "./remote";

// ---------------------------------------------------------------- セッション収集
export type * from "./types";
configureLogDetection({ rolloutEntries, codexNameFor, historyPrompt });
startItermHelper();
loadConfig();

let notifierPath: string | null | undefined; // undefined=未チェック
async function macNotify(title: string, body: string, tty: string) {
  if (notifierPath === undefined)
    notifierPath = (await sh(["sh", "-c", "command -v terminal-notifier"])).trim() || null;
  if (notifierPath) {
    const args = [notifierPath, "-title", title, "-message", body, "-group", `agd-${tty || title}`];
    if (tty) args.push("-execute", `curl -s -X POST http://localhost:${PORT}/api/focus -H 'Content-Type: application/json' -d '{"tty":"${tty}"}'`);
    await sh(args);
  } else {
    await osascript(`display notification "${body.replace(/"/g, "'")}" with title "${title.replace(/"/g, "'")}"`);
  }
  console.log(`macos notify: ${title}`);
}
function indexTargets(): IndexTarget[] {
  const cutoff = Date.now() - INDEX_DAYS * 86400_000;
  const out: IndexTarget[] = [];
  try {
    for (const d of readdirSync(CLAUDE_PROJECTS)) {
      const dir = join(CLAUDE_PROJECTS, d);
      let fs2: string[] = [];
      try { fs2 = readdirSync(dir).filter(f => f.endsWith(".jsonl")); } catch { continue; }
      for (const f of fs2) {
        try {
          const st = statSync(join(dir, f));
          if (st.mtimeMs > cutoff) out.push({ path: join(dir, f), agent: "claude", sid: f.replace(/\.jsonl$/, ""), mtime: st.mtimeMs });
        } catch {}
      }
    }
  } catch {}
  for (const m of rolloutEntries())
    if (m.id && m.mtime * 1000 > cutoff) out.push({ path: m.path, agent: "codex", sid: m.id, mtime: m.mtime * 1000 });
  return out.sort((a, b) => b.mtime - a.mtime);
}

const baseKey = (k: string) => k.split("#")[0];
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

spawnWorker();

function sendReindex() { workerPost({ type: "reindex", targets: indexTargets() }); }
setTimeout(sendReindex, 3000);
setInterval(sendReindex, 5 * 60_000);

function workerSearch(q: string): Promise<any[] | null> {
  return new Promise(res => {
    const id = ++searchSeq;
    searchPending.set(id, res);
    if (!workerPost({ type: "search", id, q })) { searchPending.delete(id); return res(null); }
    setTimeout(() => { if (searchPending.delete(id)) res(null); }, 15_000);
  });
}

// 要約リクエスト。throttled=true(起動時の埋め合わせ)は10分に1回まで
const sumAttempted = new Map<string, number>();
function requestSummary(key: string, force = false, throttled = false) {
  if (getConfig().summarize === false) return;
  const k = baseKey(key);
  if (throttled && !force && Date.now() - (sumAttempted.get(k) ?? 0) < 10 * 60_000) return;
  sumAttempted.set(k, Date.now());
  const [agent, sid] = k.split(":") as ["claude" | "codex", string];
  if (!sid) return;
  const path = agent === "claude" ? findClaudeTranscript(sid) : rolloutById(sid)?.path;
  if (path) workerPost({ type: "summarize", key: k, path, agent, force });
}

// Worker の生ヒットに名前・cwd を付与(メイン側のメタ情報を使う)
function enrichHits(raw: { path: string; agent: string; sid: string; mtime: number; count: number; snippet: string }[]): SearchHit[] {
  return raw.map(h => {
    let cwd = "", name = "";
    if (h.agent === "claude") {
      try { cwd = readHead(h.path, 200_000).match(/"cwd":"([^"]+)"/)?.[1] ?? ""; } catch {}
      name = claudeNameFor(h.sid, h.path);
    } else {
      cwd = rolloutById(h.sid)?.cwd ?? "";
      name = codexNameFor(h.sid, h.path);
    }
    return { agent: h.agent, sid: h.sid, name, cwd, mtime: h.mtime, count: h.count, snippet: h.snippet };
  });
}

// フロント資産の版。更新するとクライアントが自動リロードする。
// agd.app(WKWebView)は独自キャッシュを持ち手動リロード手段も限られるため、
// 「サーバーだけ更新してUIが古いまま」という事故を防ぐ。
function assetVersion(): string {
  let v = 0;
  for (const f of ["app.js", "i18n.js", "core.js", "mobile.js", "index.html", "m.html"]) {
    try { v = Math.max(v, statSync(join(import.meta.dir, "public", f)).mtimeMs); } catch {}
  }
  return String(Math.floor(v));
}
const ASSET_VERSION = assetVersion();
let lastSnapshot: Snapshot = { sessions: [], at: 0 };
const prevStatus = new Map<string, string>();
const wsClients = new Set<any>();
const remoteCache = new Map<string, { list: RemoteSession[]; at: number }>();
const REMOTE_POLL_MS = 5000;
const REMOTE_STALE_MS = 60_000;   // これを超えて更新できないホストは一覧から落とす

function remoteHosts(): RemoteHost[] { return getConfig().remotes ?? []; }
function remoteHostOf(host: string): RemoteHost | undefined {
  return remoteHosts().find(h => h.host === host);
}
function remoteCacheList(): RemoteSession[] {
  const now = Date.now();
  const out: RemoteSession[] = [];
  for (const [host, v] of remoteCache) {
    if (now - v.at > REMOTE_STALE_MS) continue;
    if (!remoteHostOf(host)) continue;   // 設定から消えたホストは出さない
    out.push(...v.list);
  }
  return out;
}
let sshAttachCache: { at: number; list: SshAttach[] } = { at: 0, list: [] };

async function sshAttachments(): Promise<SshAttach[]> {
  if (Date.now() - sshAttachCache.at < 3000) return sshAttachCache.list;
  const out = await psSnapshot();
  const list: SshAttach[] = [];
  for (const l of out.split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, , tty, cmd] = m;
    if (tty === "??" || !/(^|\/)ssh\s/.test(cmd)) continue;   // tty を持つ対話 ssh だけ
    // 宛先は最初の非オプション引数。-o foo / -t のようなフラグは読み飛ばす
    const toks = cmd.split(/\s+/).slice(1);
    let host = "";
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (tk === "-o" || tk === "-i" || tk === "-p" || tk === "-l" || tk === "-F") { i++; continue; }
      if (tk.startsWith("-")) continue;
      host = tk.replace(/^.*@/, "");
      break;
    }
    if (!host) continue;
    // -t の値はクォートされることがある('ops' / "ops" / ops)
    const sess = cmd.match(/tmux\s+(?:attach|attach-session|a)\b[^\n]*?-t\s+['"]?([A-Za-z0-9_.-]+)['"]?/)?.[1] ?? "";
    list.push({ host, tmuxSession: sess, tty });
  }
  sshAttachCache = { at: Date.now(), list };
  return list;
}

// リモートセッションに対応するローカル tty を返す(無ければ null)。
// tmux セッション名まで一致するものを優先し、無ければ同ホストの ssh を使う。
async function localTtyForRemote(host: string, target: string): Promise<string | null> {
  const want = target.split(":")[0];              // "consult:0.0" → "consult"
  const list = (await sshAttachments()).filter(a => a.host === host);
  return list.find(a => a.tmuxSession === want)?.tty ?? list.find(a => !a.tmuxSession)?.tty ?? null;
}

// sid からリモートホストを引く(トランスクリプト取得用)。
// リモートの sid はローカルに存在しないので、これで先に振り分ける。
function remoteHostBySid(sid: string): RemoteHost | null {
  if (!sid) return null;
  for (const v of remoteCache.values()) {
    const s = v.list.find(x => x.sid === sid && x.remote);
    if (s?.remote) return remoteHostOf(s.remote.host) ?? null;
  }
  return null;
}

function remoteOf(key: string): { h: RemoteHost; paneId: string } | null {
  if (!key) return null;
  for (const v of remoteCache.values()) {
    const s = v.list.find(x => x.key === key);
    if (s?.remote) {
      const h = remoteHostOf(s.remote.host);
      if (h) return { h, paneId: s.remote.paneId };
    }
  }
  return null;
}

let remotePolling = false;
async function pollRemotes() {
  if (remotePolling) return;
  const hosts = remoteHosts();
  if (!hosts.length) return;
  remotePolling = true;
  try {
    await Promise.all(hosts.map(async h => {
      try {
        const list: RemoteSession[] = await remoteSessions(h);
        // 画面も同時に取っておく(カード表示のたびに ssh を張らないため)
        await Promise.all(list.map(async s => {
          if (!s.remote) return;
          const text = await remoteCapture(h, s.remote.paneId);
          if (!text) return;
          s.screen = text.trimEnd();
          // waiting への昇格条件はローカルと揃える(カーソルだけの誤検出を防ぐ)
          const p = detectPrompt(s.screen);
          if (!p) return;
          s.prompt = p;
          const confident = p.kind === "numbered" || (s.agent === "codex" && p.kind === "cursor");
          if (confident && s.status === "idle") s.status = "waiting";
        }));
        remoteCache.set(h.host, { list, at: Date.now() });
      } catch (e: any) {
        console.error(`remote ${h.host}: ${e?.message ?? e}`);
      }
    }));
  } finally { remotePolling = false; }
}

// 前回スナップショットとの状態差分。通知と要約の起点になる
function detectChanges(running: Session[]): StatusChange[] {
  const changes: StatusChange[] = [];
  for (const s of running) {
    const prev = prevStatus.get(s.key);
    if (prev && prev !== s.status) changes.push({ key: s.key, name: s.name, agent: s.agent, from: prev, to: s.status, tty: s.tty });
    prevStatus.set(s.key, s.status);
  }
  return changes;
}

// 要約トリガー: busy → idle/waiting の遷移時 + 要約未作成の実行中セッション
function fireSummaries(changes: StatusChange[], running: Session[]) {
  if (getConfig().summarize === false) return;
  for (const c of changes)
    if (c.from === "busy" && (c.to === "waiting" || c.to === "idle")) requestSummary(c.key);
  for (const s of running)
    if (!summariesMap.has(baseKey(s.key))) requestSummary(s.key, false, true);
}

// macOS 通知(busy→waiting/idle)
function fireMacNotify(changes: StatusChange[]) {
  if (!getConfig().macNotify) return;
  for (const c of changes) {
    if (c.from !== "busy" || (c.to !== "waiting" && c.to !== "idle")) continue;
    const label = c.to === "waiting" ? "入力待ち" : "完了";
    macNotify(`${c.name} — ${label}`, `${c.agent} / クリックでターミナルへ`, c.tty).catch(() => {});
  }
}

async function poll() {
  try {
    await updateRolloutCache();
    loadCodexNames();
    // claudeRunning() はキャッシュ読み出しのみ(取得は refreshClaudeRunning が別タイマーで行う)
    const cr = claudeRunning();
    const xr = await codexRunning();
    const running = [...cr, ...xr, ...remoteCacheList()];
    assignStableKeys(running);
    const runningSids = new Set(running.map(s => s.sid));
    const recents = [...claudeRecent(runningSids), ...codexRecent(runningSids)]
      .filter(s => !runningSids.has(s.sid));
    fixZombieBusy(running);
    const screens = await captureScreens(running.map(s => s.tty));
    applyPrompts(running, screens);
    // git 情報(キャッシュ付き)
    await Promise.all(running.map(async s => {
      const g = await gitInfo(s.cwd);
      if (g) s.git = g;
    }));
    const order: Record<string, number> = { waiting: 0, busy: 1, idle: 2, resumable: 3 };
    const sessions = [...running, ...recents]
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.ageS - b.ageS)
      // リモートは tty を持たず pollRemotes が s.screen を埋めているので温存する
      .map(s => ({
        ...s,
        screen: (s as RemoteSession).screen ?? screens.get(s.tty),
        summary: summariesMap.get(baseKey(s.key)),
        stalled: s.tty && isTtyStalled(s.tty) ? true : undefined,
        tmuxTarget: s.tty ? tmuxTargetForTty(s.tty) : undefined,
      }));
    // キーはカードの同一性そのもの。重複すると選択が複数行に出るなど表示が壊れるため、
    // 最後に必ず一意化する(リモートは pid を持たず assignStableKeys の対象外)
    {
      const seen = new Set<string>();
      for (const s of sessions) {
        if (!seen.has(s.key)) { seen.add(s.key); continue; }
        let i = 2, k = `${s.key}#${i}`;
        while (seen.has(k)) k = `${s.key}#${++i}`;
        s.key = k;
        seen.add(k);
      }
    }
    lastSnapshot = { sessions, at: Date.now() };
    const changes = detectChanges(running);
    fireSummaries(changes, running);
    fireMacNotify(changes);
    const msg = JSON.stringify({ type: "snapshot", ...lastSnapshot, changes, assetVersion: assetVersion() });
    for (const ws of wsClients) { try { ws.send(msg); } catch {} }
  } catch (e) {
    console.error("poll error:", e);
  } finally {
    setTimeout(poll, POLL_MS);
  }
}

// ---------------------------------------------------------------- HTTP サーバー
const INDEX_HTML = join(import.meta.dir, "public", "index.html");
const COOKIE = "agd_token";
// 書き込み系(セッションを操作する)API。READONLY ではここを拒否する
const MUTATING = new Set([
  "/api/send", "/api/key", "/api/close", "/api/new", "/api/resume",
  "/api/remote-attach", "/api/remotes", "/api/config", "/api/summarize",
]);

function cookieOf(req: Request, name: string): string {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return "";
}
// 長さを揃えてから比較し、タイミング差で桁が漏れないようにする
function tokenEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// 事故防止: localhost 以外に出すのにトークンが無い構成は起動させない。
// この状態は「到達できる誰でもターミナルを操作できる」ことを意味する。
if (BIND !== "127.0.0.1" && BIND !== "localhost" && !TOKEN) {
  console.error("AGD_BIND で外部に公開する場合は AGD_TOKEN が必須です(未設定のため起動を中止)");
  console.error(`例: AGD_TOKEN=$(openssl rand -hex 24) AGD_BIND=${BIND} agd web`);
  process.exit(1);
}

function authed(req: Request, url: URL, ip?: string): boolean {
  if (!TOKEN) return true;
  // ループバック免除は実装しない。tailscale serve のようなプロキシ経由の
  // 外部アクセスも 127.0.0.1 から来るため、免除するとトークンが無意味になる
  // (実測で確認済み)。ローカルの agd.app には URL にトークンを埋めて渡す。
  const t = url.searchParams.get("token") || cookieOf(req, COOKIE)
    || (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return !!t && tokenEq(t, TOKEN);
}

try {
  Bun.serve({
  port: PORT,
  // 既定は 127.0.0.1。セッションへコマンドを送れるため、外に出すときは
  // AGD_BIND と AGD_TOKEN を必ず併用する(下の起動時チェックで警告する)
  hostname: BIND,
  idleTimeout: 60,
  async fetch(req, server) {
    const url = new URL(req.url);
    // アイコンは Cookie 無しで取りに来る(iOS のホーム画面追加など)。
    // 機密を含まないので認証前に返す
    const PUBLIC_ASSETS = new Set([
      "/favicon.ico", "/favicon-256.png",
      "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png",
      "/manifest.webmanifest",
    ]);
    if (PUBLIC_ASSETS.has(url.pathname)) {
      const name = url.pathname === "/apple-touch-icon-precomposed.png"
        ? "apple-touch-icon.png" : url.pathname.slice(1);
      const type = name.endsWith(".ico") ? "image/x-icon"
        : name.endsWith(".webmanifest") ? "application/manifest+json" : "image/png";
      return new Response(Bun.file(join(import.meta.dir, "public", name)), {
        headers: { "Content-Type": type, "Cache-Control": "no-cache" },
      });
    }
    if (!authed(req, url, server.requestIP(req)?.address)) {
      // ?token=... で来たら Cookie に載せ替えて以後の往復を楽にする
      return new Response("unauthorized", {
        status: 401,
        headers: { "Content-Type": "text/plain;charset=utf-8" },
      });
    }
    // 正しいトークンが URL で来たら Cookie に保存(以後はパラメータ不要)
    const setCookie = TOKEN && url.searchParams.get("token") === TOKEN
      ? { "Set-Cookie": `${COOKIE}=${encodeURIComponent(TOKEN)}; Path=/; Max-Age=31536000; SameSite=Lax` }
      : undefined;
    if (READONLY && req.method === "POST" && MUTATING.has(url.pathname))
      return Response.json({ error: "read-only mode" }, { status: 403 });
    if (url.pathname === "/ws") {
      if (server.upgrade(req)) return undefined as any;
      return new Response("upgrade failed", { status: 400 });
    }
    const noCache = { "Cache-Control": "no-store", ...(setCookie ?? {}) };
    if (url.pathname === "/" || url.pathname === "/index.html")
      return new Response(Bun.file(INDEX_HTML), { headers: noCache });
    // モバイルビュー(別ビュー。共通ロジックは core.js を共有する)
    if (url.pathname === "/m" || url.pathname === "/m.html")
      return new Response(Bun.file(join(import.meta.dir, "public", "m.html")), {
        headers: { ...noCache, "Content-Type": "text/html;charset=utf-8" },
      });
    // フロントの JS はいずれも no-store(更新が即反映されないと調査が難しくなる)。
    // パスは許可リストで固定し、任意のファイルを読ませない。
    {
      const JS = new Set(["/app.js", "/i18n.js", "/core.js", "/mobile.js"]);
      if (JS.has(url.pathname))
        return new Response(Bun.file(join(import.meta.dir, "public", url.pathname.slice(1))), { headers: noCache });
    }
    if (url.pathname === "/favicon.ico")
      return new Response(Bun.file(join(import.meta.dir, "public", "favicon.ico")));
    if (url.pathname === "/favicon-256.png")
      return new Response(Bun.file(join(import.meta.dir, "public", "favicon-256.png")));
    // ホーム画面に追加したときのアイコン。iOS は角を自前で丸めるため、
    // 角丸を焼き込んでいない正方形の画像を渡す
    if (url.pathname === "/apple-touch-icon.png" || url.pathname === "/apple-touch-icon-precomposed.png")
      return new Response(Bun.file(join(import.meta.dir, "public", "apple-touch-icon.png")));
    if (url.pathname === "/api/sessions")
      return Response.json(lastSnapshot);
    // SendUserFile で送られたファイルを配信する(ログのサムネイル用)。
    //
    // 任意のパスを読ませると、トークンを持つ相手にディスク全体を晒すことに
    // なる。そこで「そのセッションのトランスクリプトに実際に出てきたパス」
    // だけを許可する。ログに現れないファイルは 403 で弾く
    if (url.pathname === "/api/file") {
      const agent = url.searchParams.get("agent") ?? "";
      const sid = url.searchParams.get("sid") ?? "";
      const want = url.searchParams.get("path") ?? "";
      if (!sid || !want) return new Response("bad request", { status: 400 });
      const tpath = agent === "claude" ? findClaudeTranscript(sid) : rolloutById(sid)?.path;
      if (!tpath || !existsSync(tpath)) return new Response("not found", { status: 404 });
      if (!fileAllowedBy(tpath, want)) return new Response("forbidden", { status: 403 });
      if (!existsSync(want)) return new Response("not found", { status: 404 });
      // 大きすぎるものは返さない(サムネイル用途なので実害が無い)
      let st; try { st = statSync(want); } catch { return new Response("not found", { status: 404 }); }
      if (!st.isFile() || st.size > 200 * 1024 * 1024) return new Response("too large", { status: 413 });
      // ?dl=1 でダウンロードさせる。付けない場合はブラウザ内で表示(画像/PDF)
      const name = want.slice(want.lastIndexOf("/") + 1);
      const headers: Record<string, string> = {};
      if (url.searchParams.get("dl") === "1") {
        // ファイル名に " や改行が入っても壊れないよう、RFC 5987 形式も併記する
        const safe = name.replace(/["\\\r\n]/g, "_");
        headers["Content-Disposition"] =
          `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(name)}`;
      }
      return new Response(Bun.file(want), { headers });
    }
    if (url.pathname === "/api/projects") {
      const cwds = [...new Set(lastSnapshot.sessions.map(s => s.cwd).filter(Boolean))].sort();
      return Response.json({ projects: cwds });
    }
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      if (q.length < 2) return Response.json({ hits: [] });
      if (workerReady) {
        const raw = await workerSearch(q);
        if (raw) return Response.json({ hits: enrichHits(raw) });
      }
      // Worker 準備中・タイムアウト時は従来の grep 検索でしのぐ
      return Response.json({ hits: await searchLogs(q), indexing: workerReady ? undefined : workerProgress });
    }
    if (url.pathname === "/api/slash") {
      const agent = url.searchParams.get("agent") ?? "claude";
      const cwd = url.searchParams.get("cwd") ?? "";
      const builtins = agent === "codex" ? CODEX_SLASH : CLAUDE_SLASH;
      const seen = new Set(builtins.map(([c]) => c));
      const custom = customCommands(agent, cwd).filter(([c]) => !seen.has(c));
      return Response.json({ commands: [...builtins, ...custom].map(([cmd, desc]) => ({ cmd, desc })) });
    }
    if (url.pathname === "/api/config") {
      if (req.method === "POST") {
        const body = await req.json();
        if (typeof body.macNotify === "boolean") getConfig().macNotify = body.macNotify;
        if (typeof body.summarize === "boolean") getConfig().summarize = body.summarize;
        await saveConfig();
      }
      // AGD_PATH_STRIP: 表示上「…」に短縮する共通パスプレフィックス(例: ~/projects)
      const pathStrip = (process.env.AGD_PATH_STRIP ?? "").replace(/^~(?=\/|$)/, HOME);
      // ssh のポートフォワード越しに見ていると location.hostname が localhost になり、
      // 手元に渡す attach コマンドが「自分自身に ssh する」壊れたものになる。
      // このホストの名前を渡して、フロント側でそれを ssh 先として使えるようにする
      // tmuxBin: attach コマンドに埋める tmux の絶対パス。ssh の非対話実行は
      // /etc/zprofile を読まず PATH が /usr/bin:/bin:/usr/sbin:/sbin だけになるため、
      // 素の "tmux" では command not found になる(実測)
      return Response.json({
        ...getConfig(), pathStrip, readOnly: READONLY,
        sshHost: await sshHostName(), tmuxBin: tmuxBin(),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/key") {
      const { tty, key, keys, cardKey } = await req.json();
      const rm = remoteOf(String(cardKey ?? ""));
      if (rm) {
        const list = Array.isArray(keys) ? keys : [key];
        let out = "";
        for (const k of list) out = await remoteKey(rm.h, rm.paneId, String(k).slice(0, 10));
        return Response.json({ result: out });
      }
      if (!tty || (!key && !Array.isArray(keys))) return Response.json({ error: "tty and key(s) required" }, { status: 400 });
      const r = Array.isArray(keys)
        ? await sendKeysToTty(tty, keys.map((k: any) => String(k).slice(0, 10)))
        : await sendKeyToTty(tty, String(key).slice(0, 10));
      return Response.json({ result: r });
    }
    if (req.method === "POST" && url.pathname === "/api/new") {
      const { agent, cwd, create, cardKey } = await req.json();
      const abs = String(cwd ?? "").replace(/^~(?=\/|$)/, HOME);
      if (!abs.startsWith("/")) return Response.json({ error: "invalid cwd" }, { status: 400 });
      // リモートセッションの複製は、そのホスト側で起こす。
      // ここでローカルの存在確認にかけると /mnt/c/... のような
      // リモートにしか無いパスが必ず invalid cwd になる
      const rmNew = remoteOf(String(cardKey ?? ""));
      if (rmNew) {
        const rr = await remoteNew(rmNew.h, agent === "codex" ? "codex" : "claude", abs);
        if (rr.startsWith("error")) return Response.json({ error: rr.replace(/^error:\s*/, "") }, { status: 400 });
        return Response.json({ result: rr });
      }
      if (!existsSync(abs)) {
        if (!create) return Response.json({ error: "invalid cwd" }, { status: 400 });
        try { mkdirSync(abs, { recursive: true }); } catch (e: any) {
          return Response.json({ error: "mkdir failed: " + (e?.message ?? e) }, { status: 400 });
        }
      }
      const r = await openNew(agent === "codex" ? "codex" : "claude", abs);
      // 起動できなかったときは error として返す。UI 側は result しか見ないと
      // 失敗を成功として扱ってしまう
      if (r.startsWith("error")) return Response.json({ error: r.replace(/^error:\s*/, "") }, { status: 500 });
      return Response.json({ result: r });
    }
    if (url.pathname === "/api/transcript") {
      const agent = url.searchParams.get("agent") ?? "";
      const sid = url.searchParams.get("sid") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? 300);
      const sub = url.searchParams.get("sub");
      // リモートセッションはログもリモート側にしかないので取り寄せる
      const rh = remoteHostBySid(sid);
      let path = rh
        ? await syncRemoteTranscript(rh, agent === "claude" ? "claude" : "codex", sid)
        : (agent === "claude" ? findClaudeTranscript(sid) : rolloutById(sid)?.path);
      if (!rh && sub && agent === "claude" && /^[A-Za-z0-9_-]+$/.test(sub)) {
        const dir = claudeSubagentsDir(sid);
        path = dir ? join(dir, `agent-${sub}.jsonl`) : null;
      }
      if (!path || !existsSync(path)) return Response.json({ entries: [], start: 0, total: 0 });
      const all = readTranscript(path, agent === "claude" ? "claude" : "codex");
      // ?entry=N → 該当エントリの全文(切り詰めなし)
      const entryIdx = url.searchParams.get("entry");
      if (entryIdx !== null) return Response.json({ entry: all[Number(entryIdx)] ?? null });
      // ?before=N → それより古い limit 件 / ?from=N → N以降すべて / 指定なし → 末尾 limit 件
      const before = url.searchParams.get("before");
      const from = url.searchParams.get("from");
      let start: number;
      let end: number;
      if (before !== null) { end = Math.min(Number(before), all.length); start = Math.max(0, end - limit); }
      else if (from !== null) { start = Math.max(0, Number(from)); end = all.length; }
      else { end = all.length; start = Math.max(0, end - limit); }
      return Response.json({ entries: all.slice(start, end).map(truncateEntry), start, total: all.length });
    }
    if (url.pathname === "/api/subagents") {
      const agent = url.searchParams.get("agent") ?? "";
      const sid = url.searchParams.get("sid") ?? "";
      if (agent !== "claude") return Response.json({ subagents: [] });
      return Response.json({ subagents: listSubagents(sid) });
    }
    if (url.pathname === "/api/dirs") {
      // パス入力補完: q の親ディレクトリを列挙して前方一致のディレクトリを返す
      const q = (url.searchParams.get("q") ?? "").replace(/^~(?=\/|$)/, HOME);
      if (!q.startsWith("/")) return Response.json({ dirs: [], exists: false });
      let exists = false;
      try { exists = statSync(q).isDirectory(); } catch {}
      // browse=1: q そのものの中身を名前順に返す(モバイルのディレクトリツリー用)。
      // 既定は入力補完で、q の「親」を前方一致で絞る。件数上限も用途が違う
      // (補完は候補を絞りたい / ツリーは辿りたいので多めに返す)
      const browse = url.searchParams.get("browse") === "1" && exists;
      const cut = q.lastIndexOf("/");
      const base = browse ? q : (cut === 0 ? "/" : q.slice(0, cut));
      const prefix = browse ? "" : q.slice(cut + 1).toLowerCase();
      const limit = browse ? 300 : 15;
      const dirs: string[] = [];
      try {
        const names = readdirSync(base);
        if (browse) names.sort((a, b) => a.localeCompare(b));
        for (const name of names) {
          if (dirs.length >= limit) break;
          if (name.startsWith(".") && !prefix.startsWith(".")) continue;
          if (!name.toLowerCase().startsWith(prefix)) continue;
          const full = join(base, name);
          try { if (statSync(full).isDirectory()) dirs.push(full); } catch {}
        }
      } catch {}
      return Response.json({ dirs, exists });
    }
    if (req.method === "POST" && url.pathname === "/api/send") {
      const { tty, text, cardKey } = await req.json();
      if (!text) return Response.json({ error: "text required" }, { status: 400 });
      const rm = remoteOf(String(cardKey ?? ""));
      if (rm) return Response.json({ result: await remoteSend(rm.h, rm.paneId, String(text)) });
      if (!tty) return Response.json({ error: "tty and text required" }, { status: 400 });
      const r = await sendToTty(tty, text);
      return Response.json({ result: r });
    }
    if (url.pathname === "/api/remotes") {
      if (req.method === "GET") {
        const now = Date.now();
        return Response.json({
          remotes: remoteHosts().map(h => {
            const c = remoteCache.get(h.host);
            return {
              ...h,
              sessions: c?.list.length ?? 0,
              connected: !!c && now - c.at < REMOTE_STALE_MS,
              ageS: c ? Math.round((now - c.at) / 1000) : null,
            };
          }),
        });
      }
      if (req.method === "POST") {
        const { host, label, path, remove } = await req.json();
        if (!host) return Response.json({ error: "host required" }, { status: 400 });
        const list = remoteHosts().filter(h => h.host !== host);
        if (!remove) list.push({ host: String(host), label, path });
        else remoteCache.delete(String(host));
        getConfig().remotes = list;
        await saveConfig();
        if (!remove) pollRemotes();
        return Response.json({ ok: true, remotes: getConfig().remotes });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/summarize") {
      const { key } = await req.json();
      if (!key) return Response.json({ error: "key required" }, { status: 400 });
      requestSummary(String(key), true);
      return Response.json({ result: "queued" });
    }
    if (req.method === "POST" && url.pathname === "/api/close") {
      const { tty, cardKey } = await req.json();
      const rm = remoteOf(String(cardKey ?? ""));
      if (rm) return Response.json({ result: await remoteClose(rm.h, rm.paneId) });
      // tty が取れないセッション(端末を閉じた後など)は pid に SIGTERM を送る。
      // これが無いと一覧から消せないカードが残り続ける
      if (!tty) {
        const s = lastSnapshot.sessions.find(x => x.key === cardKey);
        if (s?.pid) {
          try { process.kill(s.pid, "SIGTERM"); return Response.json({ result: "ok(signal)" }); }
          catch (e: any) {
            // 既に死んでいるなら目的は達成されている
            if (e?.code === "ESRCH") return Response.json({ result: "ok(gone)" });
            return Response.json({ result: "error: " + (e?.message ?? e) });
          }
        }
        return Response.json({ error: "tty required" }, { status: 400 });
      }
      const r = await closeTty(tty);
      return Response.json({ result: r });
    }
    if (req.method === "POST" && url.pathname === "/api/focus") {
      const { tty, cardKey } = await req.json();
      // リモートは手元で ssh + tmux attach しているターミナルがあればそこへ飛ぶ
      const rm = remoteOf(String(cardKey ?? ""));
      if (rm) {
        const s = remoteCacheList().find(x => x.key === cardKey);
        const localTty = s?.remote ? await localTtyForRemote(s.remote.host, s.remote.target) : null;
        if (!localTty)
          // 手元に attach が無い。UI 側でターミナルを開くか尋ねられるよう情報を返す
          return Response.json({
            result: "error: no local ssh session",
            needAttach: { host: s?.remote?.host ?? "", tmuxSession: (s?.remote?.target ?? "").split(":")[0] },
          });
        // 目的のペインを手元の tmux 表示にも切り替えてからフォーカスする
        if (s?.remote) await remoteSelectPane(rm.h, s.remote.paneId);
        return Response.json({ result: await focusTty(localTty) });
      }
      const r = await focusTty(tty);
      // 前面に出せなかった理由を返す。tmux の detached セッション(agd が
      // ヘッドレス時に起こしたもの)には対応する iTerm タブが無いため、
      // 「別マシンから見ている」と区別が付かず、UI が誤った案内を出していた
      const localTmux = r.startsWith("ok") ? "" : (tmuxTargetForTty(String(tty ?? "")) ?? "");
      return Response.json({ result: r, localTmux });
    }
    if (req.method === "POST" && url.pathname === "/api/remote-attach") {
      const { host, tmuxSession } = await req.json();
      const h = remoteHostOf(String(host ?? ""));
      if (!h) return Response.json({ error: "unknown host" }, { status: 400 });
      if (!/^[A-Za-z0-9_.-]+$/.test(String(tmuxSession ?? "")))
        return Response.json({ error: "invalid tmux session" }, { status: 400 });
      return Response.json({ result: await openRemoteAttach(h, String(tmuxSession)) });
    }
    if (req.method === "POST" && url.pathname === "/api/resume") {
      const { agent, sid, cwd, fork, cardKey } = await req.json();
      // 実行中セッションの複製はクライアント指定に関わらず必ず fork する
      // (素の resume だと同一トランスクリプトに追記されログが交錯するため)
      const isRunning = lastSnapshot.sessions.some(s => s.running && s.sid === sid)
        || remoteCacheList().some(s => s.running && s.sid === sid);
      // /api/new と同じ理由でリモートは起動先のホストへ委譲する。
      // cwd は母艦に存在せず、仮に存在しても母艦で起動してしまうため
      const rmRes = remoteOf(String(cardKey ?? ""));
      if (rmRes) {
        const rr = await remoteResume(rmRes.h, agent === "codex" ? "codex" : "claude",
                                      String(sid ?? ""), String(cwd ?? ""), !!fork || isRunning);
        if (rr.startsWith("error")) return Response.json({ error: rr.replace(/^error:\s*/, "") }, { status: 400 });
        return Response.json({ result: rr });
      }
      const r = await openResume(agent, sid, cwd, !!fork || isRunning);
      if (r.startsWith("error")) return Response.json({ error: r.replace(/^error:\s*/, "") }, { status: 500 });
      return Response.json({ result: r });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      wsClients.add(ws);
      ws.send(JSON.stringify({ type: "snapshot", ...lastSnapshot, changes: [], assetVersion: assetVersion() }));
    },
    close(ws) { wsClients.delete(ws); },
    message() {},
  },
  });
} catch (e: any) {
  if (e?.code === "EADDRINUSE") {
    console.log(`agd web は既に起動しています → http://localhost:${PORT}`);
    console.log(`別ポートで起動する場合: AGD_PORT=8788 agd web / 停止する場合: pkill -f 'bun run.*server.ts'`);
    process.exit(0);
  }
  throw e;
}

console.log(`agd web: http://localhost:${PORT}`);

// claude agents は遅いことがあるので poll() とは別タイマーで回す。
// 実行中は refreshClaudeRunning 内のガードで次回起動を抑えるため、
// 間隔より取得時間が長くても多重実行にはならない。
refreshClaudeRunning();
setInterval(refreshClaudeRunning, 5000);

poll();

// リモートは ssh の往復が読めないので独立したタイマーで回す
if (remoteHosts().length) {
  for (const h of remoteHosts())
    remotePing(h).then(ok => console.log(`remote ${h.host}: ${ok ? "connected" : "unreachable (ssh か tmux が無い)"}`));
  pollRemotes();
  setInterval(pollRemotes, REMOTE_POLL_MS);
}
