// HTTP API・静的ファイル配信・認証と WebSocket ハンドラを定義する。
// サーバー設定を生成して返し、待ち受けの開始は起動側に委ねる。
// ---------------------------------------------------------------- HTTP サーバー
import { join } from "path";
import { TOKEN, PORT, BIND, READONLY, getConfig, saveConfig, HOME, codexHomeByLabel, claudeConfigDirByLabel } from "./config";
import { getSnapshot, remoteOf, remoteHostBySid, remoteHosts, remoteCacheFor, REMOTE_STALE_MS, deleteRemoteCache, pollRemotes, remoteCacheList, localTtyForRemote, remoteHostOf, addWsClient, assetVersion, removeWsClient } from "./poll";
import { claudeAccountOf, findClaudeTranscript, fileAllowedBy, searchLogs, CODEX_SLASH, CLAUDE_SLASH, AGY_SLASH, customCommands, claudeSubagentsDir, listSubagents } from "./logs";
import { rolloutById, transcriptPathFor } from "./detect";
import { existsSync, statSync, mkdirSync, readdirSync } from "fs";
import { isWorkerReady, workerSearch, enrichHits, getWorkerProgress, requestSummary } from "./index-client";
import { launchProfile, listLaunchProfiles } from "./launch-profiles";
import { sshHostName, tmuxBin, sendKeysToTty, sendKeyToTty, openNew, sendToTty, closeTty, focusTty, tmuxTargetForTty, openRemoteAttach, openResume } from "./terminal";
import { remoteKey, remoteNew, syncRemoteTranscript, remoteSend, remoteClose, remoteSelectPane, remoteResume } from "./remote";
import { readTranscript, truncateEntry } from "./transcript";
import { handleTranslate, translateClientConfig } from "./translate";
import { resolveBackend, summaryBackends, SUMMARY_BACKENDS } from "./summarizer";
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

// 401 のときに出すトークン入力画面。値はどこにも埋め込まない
const LOGIN_HTML = (wrong: boolean) => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>agd</title>
<style>
  :root{color-scheme:light dark}
  body{font:16px -apple-system,system-ui,sans-serif;margin:0;min-height:100vh;
    display:flex;align-items:center;justify-content:center;background:Canvas;color:CanvasText}
  form{width:min(360px,calc(100vw - 32px));display:flex;flex-direction:column;gap:12px}
  h1{font-size:20px;margin:0}
  p{margin:0;opacity:.75;font-size:14px}
  input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #8886}
  button{cursor:pointer}
  .err{color:#d33;opacity:1}
</style></head><body>
<form method="get">
  <h1>agd</h1>
  <p>トークンを入力してください。このブラウザに保存され、次からは入力不要です。</p>
  ${wrong ? '<p class="err">トークンが違います。</p>' : ""}
  <input name="token" type="password" autocomplete="current-password" autofocus required aria-label="トークン">
  <button type="submit">開く</button>
</form></body></html>`;

function authed(req: Request, url: URL, ip?: string): boolean {
  if (!TOKEN) return true;
  // ループバック免除は実装しない。tailscale serve のようなプロキシ経由の
  // 外部アクセスも 127.0.0.1 から来るため、免除するとトークンが無意味になる
  // (実測で確認済み)。ローカルの agd.app には URL にトークンを埋めて渡す。
  const t = url.searchParams.get("token") || cookieOf(req, COOKIE)
    || (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return !!t && tokenEq(t, TOKEN);
}

export function createServer(): Bun.Serve.Options<undefined> {
  return {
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
      // ブラウザで画面を開いたときは、トークン入力欄を出す。
      // 送信すると ?token=... 付きで同じ画面を開き直し、下で Cookie に保存される。
      // ポータルなどトークン無しのリンクから来ても、一度入力すれば以後は通る。
      if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html"))
        return new Response(LOGIN_HTML(url.searchParams.has("token")), {
          status: 401,
          headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" },
        });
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
      const JS = new Set(["/app.js", "/i18n.js", "/core.js", "/mobile.js", "/translate.js"]);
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
      return Response.json(getSnapshot());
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
      const cwds = [...new Set(getSnapshot().sessions.map(s => s.cwd).filter(Boolean))].sort();
      return Response.json({ projects: cwds });
    }
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      if (q.length < 2) return Response.json({ hits: [] });
      if (isWorkerReady()) {
        const raw = await workerSearch(q);
        if (raw) return Response.json({ hits: enrichHits(raw) });
      }
      // Worker 準備中・タイムアウト時は従来の grep 検索でしのぐ
      return Response.json({ hits: await searchLogs(q), indexing: isWorkerReady() ? undefined : getWorkerProgress() });
    }
    if (url.pathname === "/api/slash") {
      const agent = url.searchParams.get("agent") ?? "claude";
      const cwd = url.searchParams.get("cwd") ?? "";
      const builtins = agent === "codex" ? CODEX_SLASH : agent === "agy" ? AGY_SLASH : CLAUDE_SLASH;
      const seen = new Set(builtins.map(([c]) => c));
      const custom = customCommands(agent, cwd).filter(([c]) => !seen.has(c));
      return Response.json({ commands: [...builtins, ...custom].map(([cmd, desc]) => ({ cmd, desc })) });
    }
    if (url.pathname === "/api/config") {
      if (req.method === "POST") {
        const body = await req.json();
        if (typeof body.macNotify === "boolean") getConfig().macNotify = body.macNotify;
        if (typeof body.summarize === "boolean") getConfig().summarize = body.summarize;
        if (SUMMARY_BACKENDS.includes(body.summarizeBackend))
          getConfig().summarizeBackend = body.summarizeBackend;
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
        translate: translateClientConfig(),
        summarizeBackend: resolveBackend(getConfig().summarizeBackend), summaryBackends: summaryBackends(),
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
      const { agent, cwd, create, cardKey, account, profile, detached } = await req.json();
      const abs = String(cwd ?? "").replace(/^~(?=\/|$)/, HOME);
      if (!abs.startsWith("/")) return Response.json({ error: "invalid cwd" }, { status: 400 });
      // 起動プリセットは名前でだけ受け取る(引数の素通しはしない)
      const lp = profile === undefined || profile === null || profile === "" ? undefined : launchProfile(profile);
      if (profile && !lp) return Response.json({ error: "unknown profile" }, { status: 400 });
      if (lp && lp.agent !== agent) return Response.json({ error: `profile ${lp.name} is for ${lp.agent}` }, { status: 400 });
      // リモートセッションの複製は、そのホスト側で起こす。
      // ここでローカルの存在確認にかけると /mnt/c/... のような
      // リモートにしか無いパスが必ず invalid cwd になる
      const rmNew = remoteOf(String(cardKey ?? ""));
      if (rmNew) {
        if (lp) return Response.json({ error: "profile is not supported for remote hosts" }, { status: 400 });
        const rr = await remoteNew(rmNew.h, agent === "codex" || agent === "agy" ? agent : "claude", abs);
        if (rr.startsWith("error")) return Response.json({ error: rr.replace(/^error:\s*/, "") }, { status: 400 });
        return Response.json({ result: rr });
      }
      if (!existsSync(abs)) {
        if (!create) return Response.json({ error: "invalid cwd" }, { status: 400 });
        try { mkdirSync(abs, { recursive: true }); } catch (e: any) {
          return Response.json({ error: "mkdir failed: " + (e?.message ?? e) }, { status: 400 });
        }
      }
      const localAgent = agent === "codex" || agent === "agy" ? agent : "claude";
      const card = getSnapshot().sessions.find(s => s.key === cardKey && s.agent === localAgent && !s.remote);
      const label = account ?? card?.account ?? (card?.sid
        ? (localAgent === "codex" ? rolloutById(card.sid)?.account : claudeAccountOf(card.sid)) : undefined);
      // agy には複数アカウントの仕組みが無い
      const resolvedAccount = localAgent === "agy" ? undefined
        : (localAgent === "codex" ? codexHomeByLabel : claudeConfigDirByLabel)(label).label;
      let launch: { bin: string; args: string[]; disabled: string[] } | undefined;
      if (lp) {
        try { launch = await lp.prepare(abs, resolvedAccount); } catch (e: any) {
          return Response.json({ error: `profile ${lp.name}: ` + String(e?.message ?? e).slice(0, 300) }, { status: 500 });
        }
      }
      const r = await openNew(localAgent, abs, resolvedAccount, launch, detached === true);
      // 起動できなかったときは error として返す。UI 側は result しか見ないと
      // 失敗を成功として扱ってしまう
      if (r.startsWith("error")) return Response.json({ error: r.replace(/^error:\s*/, "") }, { status: 500 });
      return Response.json(launch ? { result: r, profile: lp!.name, disabledMcp: launch.disabled } : { result: r });
    }
    if (req.method === "GET" && url.pathname === "/api/launch-profiles") {
      return Response.json({ profiles: listLaunchProfiles() });
    }
    if (url.pathname === "/api/transcript") {
      const agent = url.searchParams.get("agent") ?? "";
      const sid = url.searchParams.get("sid") ?? "";
      if (!sid) return Response.json({ error: "sid required" }, { status: 400 });
      const limit = Number(url.searchParams.get("limit") ?? 300);
      const sub = url.searchParams.get("sub");
      // リモートセッションはログもリモート側にしかないので取り寄せる
      const rh = remoteHostBySid(sid);
      let path = rh
        ? await syncRemoteTranscript(rh, agent === "claude" ? "claude" : "codex", sid)
        : transcriptPathFor(agent, sid);
      if (!rh && sub && agent === "claude" && /^[A-Za-z0-9_-]+$/.test(sub)) {
        const dir = claudeSubagentsDir(sid);
        path = dir ? join(dir, `agent-${sub}.jsonl`) : null;
      }
      // agy は仮想パス(SQLite の中)なので存在確認しない
      if (!path || (agent !== "agy" && !existsSync(path))) return Response.json({ entries: [], start: 0, total: 0 });
      const all = readTranscript(path, agent === "claude" || agent === "agy" ? agent : "codex");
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
      if (agent !== "claude" || !sid) return Response.json({ subagents: [] });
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
            const c = remoteCacheFor(h.host);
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
        else deleteRemoteCache(String(host));
        getConfig().remotes = list;
        await saveConfig();
        if (!remove) pollRemotes();
        return Response.json({ ok: true, remotes: getConfig().remotes });
      }
    }
    // 翻訳モジュール(オプトイン)。読むだけで何も変えないので READONLY でも使える
    if (req.method === "POST" && url.pathname === "/api/translate") return handleTranslate(req);
    if (req.method === "POST" && url.pathname === "/api/summarize") {
      const { key } = await req.json();
      if (!key) return Response.json({ error: "key required" }, { status: 400 });
      if (/^(claude|codex):pid:/.test(String(key)) || getSnapshot().sessions.some(s => s.key === key && !s.sid))
        return Response.json({ error: "sid required" }, { status: 400 });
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
        const s = getSnapshot().sessions.find(x => x.key === cardKey);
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
      const { agent, sid, cwd, fork, cardKey, account } = await req.json();
      if (!sid) return Response.json({ error: "sid required" }, { status: 400 });
      // 実行中セッションの複製はクライアント指定に関わらず必ず fork する
      // (素の resume だと同一トランスクリプトに追記されログが交錯するため)
      const isRunning = getSnapshot().sessions.some(s => s.running && s.sid === sid)
        || remoteCacheList().some(s => s.running && s.sid === sid);
      // /api/new と同じ理由でリモートは起動先のホストへ委譲する。
      // cwd は母艦に存在せず、仮に存在しても母艦で起動してしまうため
      const rmRes = remoteOf(String(cardKey ?? ""));
      if (rmRes) {
        const rr = await remoteResume(rmRes.h, agent === "codex" || agent === "agy" ? agent : "claude",
                                      String(sid ?? ""), String(cwd ?? ""), !!fork || isRunning);
        if (rr.startsWith("error")) return Response.json({ error: rr.replace(/^error:\s*/, "") }, { status: 400 });
        return Response.json({ result: rr });
      }
      const label = account ?? getSnapshot().sessions.find(s => s.agent === agent && !s.remote && s.sid === sid)?.account
        ?? (agent === "codex" ? rolloutById(sid)?.account : agent === "agy" ? undefined : claudeAccountOf(sid));
      const resolvedAccount = agent === "agy" ? undefined
        : (agent === "codex" ? codexHomeByLabel : claudeConfigDirByLabel)(label).label;
      const r = await openResume(agent, sid, cwd, !!fork || isRunning, resolvedAccount);
      if (r.startsWith("error")) return Response.json({ error: r.replace(/^error:\s*/, "") }, { status: 500 });
      return Response.json({ result: r });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      addWsClient(ws);
      ws.send(JSON.stringify({ type: "snapshot", ...getSnapshot(), changes: [], assetVersion: assetVersion() }));
    },
    close(ws) { removeWsClient(ws); },
    message() {},
  },
  };
}
