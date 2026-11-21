// agd web — AI Agent Session Dashboard server (Bun)
// 実行中の Claude Code / Codex セッションの一覧・ライブ画面・ログ閲覧・入力送信・通知を
// ブラウザに提供する。起動: bun run server.ts (デフォルト http://localhost:8787)
import { createServer } from "./api";
import { assetVersion, remoteHosts, pollRemotes, poll, REMOTE_POLL_MS } from "./poll";
import { startIndexer } from "./index-client";
import { rolloutEntries, codexNameFor, historyPrompt, refreshClaudeRunning } from "./detect";
import { configureLogDetection } from "./logs";
import { startItermHelper } from "./terminal";
import { loadConfig, PORT, BIND, TOKEN } from "./config";
import { remotePing } from "./remote";
import { startMcpServer } from "./mcp/server";

// ---------------------------------------------------------------- セッション収集
export type * from "./types";
// 事故防止: localhost 以外に出すのにトークンが無い構成は起動させない。
// この状態は「到達できる誰でもターミナルを操作できる」ことを意味する。
if (BIND !== "127.0.0.1" && BIND !== "localhost" && !TOKEN) {
  console.error("AGD_BIND で外部に公開する場合は AGD_TOKEN が必須です(未設定のため起動を中止)");
  console.error(`例: AGD_TOKEN=$(openssl rand -hex 24) AGD_BIND=${BIND} agd web`);
  process.exit(1);
}

configureLogDetection({ rolloutEntries, codexNameFor, historyPrompt });
startItermHelper();
loadConfig();

startIndexer();
const ASSET_VERSION = assetVersion();

try {
  Bun.serve(createServer());
} catch (e: any) {
  if (e?.code === "EADDRINUSE") {
    console.log(`agd web は既に起動しています → http://localhost:${PORT}`);
    console.log(`別ポートで起動する場合: AGD_PORT=8788 agd web / 停止する場合: pkill -f 'bun run.*server.ts'`);
    process.exit(0);
  }
  throw e;
}

console.log(`agd web: http://localhost:${PORT}`);
startMcpServer();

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
