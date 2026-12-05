// ローカル・リモートの検出結果を統合し、スナップショットと状態差分を更新する。
// WebSocket 接続とリモートキャッシュを保持し、poll の呼び出しで更新を開始する。
// フロント資産の版。更新するとクライアントが自動リロードする。
// agd.app(WKWebView)は独自キャッシュを持ち手動リロード手段も限られるため、
// 「サーバーだけ更新してUIが古いまま」という事故を防ぐ。
import { statSync } from "fs";
import { join } from "path";
import { type Snapshot, type RemoteSession, type SshAttach, type Session, type StatusChange } from "./types";
import { type RemoteHost, remoteSessions, remoteCapture } from "./remote";
import { getConfig, POLL_MS, MULTI_ACCOUNT, CLAUDE_CONFIG_DIRS, CODEX_MULTI_ACCOUNT, CODEX_HOMES } from "./config";
import { psSnapshot, updateRolloutCache, loadCodexNames, claudeRunning, codexRunning, agyRunning, assignStableKeys, claudeRecent, codexRecent, agyRecent, fixZombieBusy, applyPrompts, gitInfo } from "./detect";
import { detectPrompt } from "./screen";
import { captureScreens, isTtyStalled, tmuxTargetForTty, isAltScreenTty } from "./terminal";
import { fullscreenReply, pruneReplyCache } from "./reply";
import { summaryFor, baseKey } from "./index-client";
import { fireSummaries, fireMacNotify } from "./notify";

export function assetVersion(): string {
  let v = 0;
  for (const f of ["app.js", "i18n.js", "core.js", "mobile.js", "index.html", "m.html"]) {
    try { v = Math.max(v, statSync(join(import.meta.dir, "public", f)).mtimeMs); } catch {}
  }
  return String(Math.floor(v));
}

let lastSnapshot: Snapshot = { sessions: [], at: 0, multiAccount: MULTI_ACCOUNT, accounts: CLAUDE_CONFIG_DIRS.map(c => c.label), codexMultiAccount: CODEX_MULTI_ACCOUNT, codexAccounts: CODEX_HOMES.map(c => c.label) };

const prevStatus = new Map<string, string>();

const wsClients = new Set<any>();

const remoteCache = new Map<string, { list: RemoteSession[]; at: number }>();

export const REMOTE_POLL_MS = 5000;

export const REMOTE_STALE_MS = 60_000;   // これを超えて更新できないホストは一覧から落とす

export function remoteHosts(): RemoteHost[] { return getConfig().remotes ?? []; }

export function remoteHostOf(host: string): RemoteHost | undefined {
  return remoteHosts().find(h => h.host === host);
}

export function remoteCacheList(): RemoteSession[] {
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
export async function localTtyForRemote(host: string, target: string): Promise<string | null> {
  const want = target.split(":")[0];              // "consult:0.0" → "consult"
  const list = (await sshAttachments()).filter(a => a.host === host);
  return list.find(a => a.tmuxSession === want)?.tty ?? list.find(a => !a.tmuxSession)?.tty ?? null;
}

// sid からリモートホストを引く(トランスクリプト取得用)。
// リモートの sid はローカルに存在しないので、これで先に振り分ける。
export function remoteHostBySid(sid: string): RemoteHost | null {
  if (!sid) return null;
  for (const v of remoteCache.values()) {
    const s = v.list.find(x => x.sid === sid && x.remote);
    if (s?.remote) return remoteHostOf(s.remote.host) ?? null;
  }
  return null;
}

export function remoteOf(key: string): { h: RemoteHost; paneId: string } | null {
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

export async function pollRemotes() {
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

export async function poll() {
  try {
    await updateRolloutCache();
    loadCodexNames();
    // agents の取得は別タイマーで行い、登録前のプロセスだけ ps から補う
    const cr = await claudeRunning();
    const xr = await codexRunning();
    const ar = await agyRunning();
    const running = [...cr, ...xr, ...ar, ...remoteCacheList()];
    assignStableKeys(running);
    const runningSids = new Set(running.map(s => s.sid));
    const recents = [...claudeRecent(runningSids), ...codexRecent(runningSids), ...agyRecent(runningSids)]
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
        summary: summaryFor(baseKey(s.key)),
        stalled: s.tty && isTtyStalled(s.tty) ? true : undefined,
        tmuxTarget: s.tty ? tmuxTargetForTty(s.tty) : undefined,
        // 全画面 TUI は画面の高さ分しか取れないので、溢れた最終応答を添える
        reply: s.agent === "claude" && s.sid && s.tty && !s.remote && isAltScreenTty(s.tty)
          ? fullscreenReply(s.sid, screens.get(s.tty)) : undefined,
      }));
    pruneReplyCache(runningSids);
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
    lastSnapshot = { ...lastSnapshot, sessions, at: Date.now() };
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

export function getSnapshot() { return lastSnapshot; }
export function addWsClient(ws: any) { wsClients.add(ws); }
export function removeWsClient(ws: any) { wsClients.delete(ws); }
export function remoteCacheFor(host: string) { return remoteCache.get(host); }
export function deleteRemoteCache(host: string) { remoteCache.delete(host); }
