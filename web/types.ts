// セッション・スナップショット・検索結果などの共有型を定義する。
// 実行処理を持たず、各モジュールから型だけを参照できる。
// ---------------------------------------------------------------- rollout メタキャッシュ
import { type PromptInfo } from "./screen";

export type RolloutMeta = { path: string; id: string; account: string; cwd: string; mtime: number; started: number };

export type GitInfo = { branch: string; dirty: number; ahead: number; behind: number };

// エージェントの種類。増やすときは grep "Agent" で分岐を洗う
export type Agent = "claude" | "codex" | "agy";

export type Session = {
  key: string;            // agent:sid
  agent: Agent;
  sid: string;
  account?: string;      // エージェントのホームのラベル
  name: string;
  title?: string;        // Claude アプリの表示名(ai-title)。あれば併記する
  cwd: string;
  status: string;         // busy | waiting | idle | resumable
  running: boolean;
  tty: string;            // ttysNNN ("" なら不明)
  pid?: number;
  ageS: number;           // 最終アクティビティからの秒数(概算)
  prompt?: PromptInfo;    // 画面から検出した選択プロンプト
  git?: GitInfo;
  stalled?: boolean;      // iTerm2 AppleScript がタイムアウトした tty は一時隔離する
  // 手元の tmux ペイン位置("work:3.0" 形式)。ブラウザを別マシンで開いていると
  // ジャンプが届かないため、代わりに attach コマンドを組み立てるのに使う。
  // 上の remote.target と違い、これは母艦自身で動いている tmux を指す
  tmuxTarget?: string;
  // ssh 越しの tmux ペイン。これがあるとキャプチャ・操作は remote 経由になる
  remote?: { host: string; paneId: string; target: string };
};

// ---------------------------------------------------------------- 横断ログ検索
export type SearchHit = { account?: string; agent: string; sid: string; name: string; cwd: string; mtime: number; count: number; snippet: string };

export type IndexTarget = { account?: string; path: string; agent: Agent; sid: string; mtime: number };

// ---------------------------------------------------------------- ポーリング + WebSocket
// reply: 全画面 TUI で画面に収まらなかった最終応答(web/reply.ts)
export type Snapshot = { multiAccount: boolean; accounts: string[]; codexMultiAccount: boolean; codexAccounts: string[]; sessions: (Session & { screen?: string; reply?: string })[]; at: number };

// ---------------------------------------------------------------- リモート(ssh + tmux)
// ssh は往復が読めないためメインのポーリングとは分離し、独立タイマーで
// キャッシュを更新する。poll() はキャッシュを読むだけなので遅延に巻き込まれない。
export type RemoteSession = Session & { screen?: string };

// カードキーから remote 情報を引く。操作系 API はまずこれを見て、
// 該当すれば ssh 経由に振り分ける(リモートは tty を持たないため)
// 手元のターミナルで `ssh <host> ... tmux attach -t <session>` を開いていれば、
// その tty にフォーカスすればリモートの画面が見られる。f(ジャンプ)を
// リモートでも成立させるため、ローカルの ssh プロセスから対応表を作る。
export type SshAttach = { host: string; tmuxSession: string; tty: string };

export type StatusChange = { key: string; name: string; agent: string; from: string; to: string; tty: string };

export type { PromptInfo } from "./screen";
