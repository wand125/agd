// 環境変数とパス・時間設定をモジュール評価時に一度だけ確定する。
// 設定ファイルは起動側から読み込み、参照と保存の窓口を提供する。
import { homedir } from "os";
import { join, resolve, basename } from "path";
import { type RemoteHost } from "./remote";
import { readFileSync, readdirSync, statSync } from "fs";

export const PORT = Number(process.env.AGD_PORT || 8787);

export const HOME = homedir();

export type CodexHome = { dir: string; label: string; sessions: string; index: string; prompts: string; isDefault: boolean };

// 明示指定では未作成のホームも含める。ログイン前は config.toml だけでも拾う。
export const CODEX_HOMES: CodexHome[] = (() => {
  const defaultDir = join(HOME, ".codex");
  let extras: string[] = [];
  if (process.env.AGD_CODEX_HOMES !== undefined) {
    extras = process.env.AGD_CODEX_HOMES.split(":").filter(Boolean)
      .map(p => resolve(p.replace(/^~(?=\/|$)/, HOME)));
  } else {
    try {
      extras = readdirSync(HOME).filter(n => n.startsWith(".codex-")).sort()
        .map(n => join(HOME, n)).filter(p => {
          try { if (!statSync(p).isDirectory()) return false; } catch { return false; }
          try { if (statSync(join(p, "sessions")).isDirectory()) return true; } catch {}
          try { return statSync(join(p, "config.toml")).isFile(); } catch { return false; }
        });
    } catch {}
  }
  return [...new Set([defaultDir, ...extras])].map(dir => ({
    dir, label: dir === defaultDir ? "main" : basename(dir).replace(/^\.codex-/, ""),
    sessions: join(dir, "sessions"), index: join(dir, "session_index.jsonl"),
    prompts: join(dir, "prompts"), isDefault: dir === defaultDir,
  }));
})();

export function codexHomeByLabel(label?: string): CodexHome {
  return CODEX_HOMES.find(c => c.label === label) ?? CODEX_HOMES[0];
}

export const CODEX_MULTI_ACCOUNT = CODEX_HOMES.length > 1;

export type ClaudeConfigDir = { dir: string; label: string; projects: string; history: string; isDefault: boolean };

// 明示指定では未作成の設定ディレクトリも含める。自動探索では projects のあるものだけ拾う。
export const CLAUDE_CONFIG_DIRS: ClaudeConfigDir[] = (() => {
  const defaultDir = join(HOME, ".claude");
  let extras: string[] = [];
  if (process.env.AGD_CLAUDE_CONFIG_DIRS !== undefined) {
    extras = process.env.AGD_CLAUDE_CONFIG_DIRS.split(":").filter(Boolean)
      .map(p => resolve(p.replace(/^~(?=\/|$)/, HOME)));
  } else {
    try {
      extras = readdirSync(HOME).filter(n => n.startsWith(".claude-")).sort()
        .map(n => join(HOME, n)).filter(p => {
          try { return statSync(p).isDirectory() && statSync(join(p, "projects")).isDirectory(); }
          catch { return false; }
        });
    } catch {}
  }
  return [...new Set([defaultDir, ...extras])].map(dir => ({
    dir, label: dir === defaultDir ? "main" : basename(dir).replace(/^\.claude-/, ""),
    projects: join(dir, "projects"), history: join(dir, "history.jsonl"), isDefault: dir === defaultDir,
  }));
})();

export function claudeConfigDirByLabel(label?: string): ClaudeConfigDir {
  return CLAUDE_CONFIG_DIRS.find(c => c.label === label) ?? CLAUDE_CONFIG_DIRS[0];
}

export const MULTI_ACCOUNT = CLAUDE_CONFIG_DIRS.length > 1;

export const CLAUDE_PROJECTS = join(HOME, ".claude", "projects");

export const CLAUDE_HISTORY = join(HOME, ".claude", "history.jsonl");

export const POLL_MS = 2500;

// 端末画面をどこまで遡って取り込むか(行)。AGD_SCROLLBACK で変えられる
export const SCROLLBACK = Number(process.env.AGD_SCROLLBACK || 200);

export const BUSY_WINDOW_S = 20;

export const RECENT_LIMIT = 10;

export const OSASCRIPT_TIMEOUT_MS = 3000;

// ---------------------------------------------------------------- 設定 + macOS 通知
const CONFIG_PATH = join(HOME, ".cache", "agd", "config.json");

let config: { macNotify: boolean; summarize?: boolean; summarizeBackend?: "claude" | "local"; remotes?: RemoteHost[] } =
  { macNotify: false, summarize: true, remotes: [] };

export async function saveConfig() { try { await Bun.write(CONFIG_PATH, JSON.stringify(config)); } catch {} }

// ---- tmux 内で起動する ----
// 素の tty で起動すると外(Neo/iPhone 等)から attach できない。tmux 内なら
// 切断してもセッションが残り、外出先の端末から attach して続きを触れる。
// AGD_TMUX=0 で従来どおり素の tty 起動に戻せる。
export const USE_TMUX = !/^(0|false|no)$/i.test(process.env.AGD_TMUX || "");

// ---------------------------------------------------------------- 検索・要約 Worker
// SQLite/FTS/LLM要約は search-worker.ts(別スレッド)で実行し、メインの
// イベントループ(HTTP/ポーリング)を決してブロックさせない。
export const INDEX_DAYS = Number(process.env.AGD_INDEX_DAYS || 14);

// ---- アクセス制御 ----
// 既定は 127.0.0.1 バインドで到達者＝本人なので認証不要。tailscale serve 等で
// LAN/tailnet に出す場合のみ AGD_TOKEN を設定する。到達できる者はセッションへ
// コマンドを送れるため、公開時は多重防御としてトークンを要求する。
export const TOKEN = (process.env.AGD_TOKEN || "").trim();

export const BIND = process.env.AGD_BIND || "127.0.0.1";

// 送信系を止める。スマホからは監視だけしたい場合に使う
export const READONLY = /^(1|true|yes)$/i.test(process.env.AGD_READONLY || "");

export function loadConfig() {
  try { config = { ...config, ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) }; } catch {}
  if (!Array.isArray(config.remotes)) config.remotes = [];
}

export function getConfig() { return config; }
