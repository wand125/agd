// 起動プリセット(launch profile)。
//
// /api/new と MCP の start_session から名前で選ぶ。任意の引数を API から受け取ると
// openNew が組み立てるシェル文字列に差し込まれる余地ができるため、引数はここで
// 定義したものだけを使い、API からは名前しか受け取らない。
//
// codex-nomcp: MCP・プラグイン・ChatGPT apps・内蔵ウェブ検索を外した Codex。
//   - `-c 'mcp_servers={}'` は既存の設定にマージされて効かない(0.164.0 で実測)
//   - MCP の一覧を固定で書くと config.toml に増えたときに漏れるので、起動のたびに
//     `codex mcp list --json` で取り、全部を enabled=false にする
//   - 上書き後にもう一度 mcp list を取り、enabled のものが 1 つでも残れば起動しない
//     (fail closed)。一覧が取れない・JSON が読めないときも起動しない
import { codexHomeByLabel } from "./config";
import { runCommand } from "./proc";

export type LaunchProfile = {
  name: string;
  agent: "codex";
  description: string;
  // 起動に使う実行ファイルと追加引数を返す。失敗時は例外
  prepare(cwd: string, account?: string): Promise<{ bin: string; args: string[]; disabled: string[] }>;
};

// MCP サーバー名として受け付ける文字。シェルにも TOML のキーにも安全なものだけ
const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const BASE_ARGS = ["--disable", "plugins", "--disable", "apps", "-c", "web_search=disabled"];
const LIST_TIMEOUT_MS = 20_000;

function codexEnv(account?: string): Record<string, string> {
  const home = codexHomeByLabel(account);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "CODEX_HOME") env[k] = v;
  if (!home.isDefault) env.CODEX_HOME = home.dir;
  return env;
}

type McpEntry = { name?: unknown; enabled?: unknown };

// テストから差し替えられるようにしておく
export type McpLister = (bin: string, args: string[], cwd: string, env: Record<string, string>) => Promise<McpEntry[]>;

export const listMcp: McpLister = async (bin, args, cwd, env) => {
  // runCommand は cwd を取らないので sh 経由で移動する(引数は配列のまま渡す)
  const r = await runCommand(["/bin/sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", cwd, bin, ...args, "mcp", "list", "--json"],
    undefined, LIST_TIMEOUT_MS, env);
  if (r.timedOut) throw new Error("codex mcp list timed out");
  let parsed: unknown;
  try { parsed = JSON.parse(r.out); } catch {
    throw new Error("codex mcp list returned non-JSON: " + (r.err.trim().split("\n")[0] ?? "").slice(0, 200));
  }
  if (!Array.isArray(parsed)) throw new Error("codex mcp list returned unexpected JSON");
  return parsed as McpEntry[];
};

export async function buildCodexNoMcp(bin: string, cwd: string, env: Record<string, string>, lister: McpLister = listMcp) {
  // プラグイン由来の MCP(codex_app・cua_repl など)は --disable plugins で一覧から消える。
  // mcp_servers.<名前> を付けると中身の無い定義ができてしまうので、先に BASE_ARGS を
  // 付けた状態の一覧を取り、残ったものだけを無効化する
  const first = await lister(bin, BASE_ARGS, cwd, env);
  const names: string[] = [];
  for (const e of first) {
    if (typeof e?.name !== "string" || !SAFE_NAME.test(e.name)) throw new Error("unexpected MCP server name: " + String(e?.name).slice(0, 80));
    names.push(e.name);
  }
  const args = [...BASE_ARGS, ...names.flatMap(n => ["-c", `mcp_servers.${n}.enabled=false`])];
  const check = await lister(bin, args, cwd, env);
  const still = check.filter(e => e?.enabled !== false).map(e => String(e?.name));
  if (still.length) throw new Error("MCP servers still enabled: " + still.join(", "));
  return { bin, args, disabled: names };
}

export const LAUNCH_PROFILES: Record<string, LaunchProfile> = {
  "codex-nomcp": {
    name: "codex-nomcp",
    agent: "codex",
    description: "Codex without MCP servers, plugins, ChatGPT apps or built-in web search",
    async prepare(cwd, account) {
      const env = codexEnv(account);
      // 確認に使った実行ファイルと起動する実行ファイルを一致させる(PATH の解決差を避ける)
      const bin = Bun.which("codex", { PATH: env.PATH ?? "" });
      if (!bin) throw new Error("codex not found in PATH");
      return buildCodexNoMcp(bin, cwd, env);
    },
  },
};

export function launchProfile(name: unknown): LaunchProfile | undefined {
  return typeof name === "string" && Object.hasOwn(LAUNCH_PROFILES, name) ? LAUNCH_PROFILES[name] : undefined;
}

export function listLaunchProfiles() {
  return Object.values(LAUNCH_PROFILES).map(p => ({ name: p.name, agent: p.agent, description: p.description }));
}
