// Claude Code・Codex の実行中／再開可能セッションと関連メタ情報を検出する。
// 検出キャッシュと安定キーを保持し、画面由来の状態補正を行う。
import { type RolloutMeta, type Session, type GitInfo } from "./types";
import { readdirSync, statSync, existsSync, readFileSync, openSync, readSync, closeSync } from "fs";
import { basename, join } from "path";
import { CODEX_HOMES, BUSY_WINDOW_S, CLAUDE_CONFIG_DIRS, RECENT_LIMIT } from "./config";
import { sh } from "./proc";
import { claudeAccountOf, claudeTranscripts, aiTitleForSid, aiTitleOf, findClaudeTranscript, askPromptForSid } from "./logs";
import { readHead } from "./transcript";
import { detectPrompt } from "./screen";
import { agyConversations, agyConversationById, agyByCwd, agyNameFor, parseAgyProcess, agyVirtualPath } from "./agy";

const rolloutCache = new Map<string, RolloutMeta>(); // path → meta
const ignoredRollouts = new Map<string, number>(); // サブエージェントの再読込を避ける

// ファイル名から作成時刻(秒)を取る。取れなければ 0
function rolloutStartedAt(path: string): number {
  const m = path.match(/rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return 0;
  const [, y, mo, d, h, mi, sec] = m;
  return new Date(+y, +mo - 1, +d, +h, +mi, +sec).getTime() / 1000;
}

function listRolloutFiles(): { path: string; account: string }[] {
  const out: { path: string; account: string }[] = [];
  const walk = (dir: string, account: string) => {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, account);
      else if (e.endsWith(".jsonl")) out.push({ path: p, account });
    }
  };
  for (const home of CODEX_HOMES) walk(home.sessions, home.label);
  return out;
}

export async function updateRolloutCache() {
  const files = listRolloutFiles();
  const present = new Set(files.map(f => f.path));
  for (const p of rolloutCache.keys()) if (!present.has(p)) rolloutCache.delete(p);
  for (const p of ignoredRollouts.keys()) if (!present.has(p)) ignoredRollouts.delete(p);
  for (const { path: p, account } of files) {
    let st; try { st = statSync(p); } catch { continue; }
    const cached = rolloutCache.get(p);
    if (cached) { cached.mtime = st.mtimeMs / 1000; continue; }
    if (ignoredRollouts.get(p) === st.mtimeMs) continue;
    // 先頭行のみ読む
    try {
      // 先頭行は base_instructions を含み数百KBになりうる
      const fh = Bun.file(p);
      const head = await fh.slice(0, 1_000_000).text();
      const line = head.split("\n")[0];
      const meta = JSON.parse(line);
      // guardian などのサブエージェントも rollout を残す
      // (source: {subagent: …})。会話ではなく承認判定のログなので、
      // カードに割り当ててはいけない。これを候補に含めていたため、
      // 別セッションのカードがサブエージェントのログを表示していた
      if (JSON.stringify(meta?.payload?.source ?? {}).includes("subagent")) {
        ignoredRollouts.set(p, st.mtimeMs);
        continue;
      }
      rolloutCache.set(p, {
        path: p, account,
        id: meta?.payload?.id ?? "",
        cwd: meta?.payload?.cwd ?? "",
        mtime: st.mtimeMs / 1000,
        // ファイル名の rollout-YYYY-MM-DDTHH-MM-SS が作成時刻。
        // mtime は最終更新なので、古いセッションを触ると「新しい」ように見える。
        // プロセスの起動時刻と突き合わせるにはこちらが要る
        started: rolloutStartedAt(p),
      });
    } catch { /* 不完全な行は無視 */ }
  }
}

function rolloutByCwd(cwd: string): RolloutMeta | undefined {
  let best: RolloutMeta | undefined;
  for (const m of rolloutEntries())
    if (m.cwd === cwd && (!best || m.mtime > best.mtime)) best = m;
  return best;
}

// 同じ cwd で codex を複数起動している場合、rolloutByCwd はどちらにも同じ
// (最新の)rollout を返す。sid が衝突して 2 つ目が seenSid で捨てられ、
// 一覧から丸ごと消えていた(実際に ttys071 のセッションが出ていなかった)。
// 使用済みを避けながら新しい順に割り当てる
// プロセスの起動時刻に最も近い作成時刻の rollout を選ぶ。
//
// mtime(最終更新)で選ぶと、古いセッションを最近触っただけで「新しい」と
// みなされ、別プロセスの rollout を取ってしまう。実際に、9/3 起動の
// プロセスが 9/4 作成の rollout を掴み、画面(tty 由来)とログ(sid 由来)が
// 食い違っていた。作成時刻同士なら1対1で対応する
// strict=true: 起動より後に作られた rollout しか採らない。起動直後で自分の rollout が
// まだ無い(または未スキャンの)プロセスに、同じ cwd の既存セッションの sid を渡すと、
// その sid を持つ既存カードに新プロセスの tty が載って画面が置き換わる(Ctrl+N の複製で
// 実際に起きた)。該当なしなら undefined を返し、rollout が現れるまで pid キーで出す
function rolloutByCwdExcluding(cwd: string, used: Set<string>, startedAt = 0, strict = false): RolloutMeta | undefined {
  const cands = [...rolloutEntries()].filter(m => m.cwd === cwd && !used.has(m.id));
  if (!cands.length) return undefined;
  if (!startedAt) return strict ? undefined : cands.reduce((a, b) => (b.mtime > a.mtime ? b : a));

  // /new を使うと、同じプロセスのまま新しい rollout に切り替わる。
  // 起動時刻だけで選ぶと最初の rollout に貼り付いたままになり、
  // 画面(いまの会話)とログ(切替前の会話)が食い違う(実際にそうなっていた)。
  //
  // プロセス起動以降に作られた rollout のうち、最後に書かれたものが
  // 「いま動いている会話」。多少の誤差を許すため 60 秒の猶予を持たせる。
  const after = cands.filter(m => m.started && m.started >= startedAt - 60);
  if (after.length) return after.reduce((a, b) => (b.mtime > a.mtime ? b : a));
  if (strict) return undefined;

  // 起動より後のものが無ければ、起動時刻に最も近いものを採る
  return cands.reduce((a, b) =>
    Math.abs((b.started || 0) - startedAt) < Math.abs((a.started || 0) - startedAt) ? b : a);
}

export function rolloutById(id: string): RolloutMeta | undefined {
  for (const m of rolloutEntries()) if (m.id === id) return m;
  return undefined;
}

// ---------------------------------------------------------------- codex セッション名
const codexNames = new Map<string, string>();
const codexNameIndexVersions = new Map<string, string>();

export function loadCodexNames() {
  for (const home of CODEX_HOMES) try {
    const st = statSync(home.index);
    const version = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (codexNameIndexVersions.get(home.index) === version) continue;
    // 末尾N行への制限は、更新の多い環境で古い会話の名前を消してしまう。
    // 全件を読み、後の行の改名を優先する。変更がない間は再読込しない。
    const lines = readFileSync(home.index, "utf8").split("\n");
    for (const l of lines) {
      try {
        const o = JSON.parse(l);
        if (typeof o.id === "string" && typeof o.thread_name === "string" && o.thread_name.trim()) {
          codexNames.set(`${home.label}:${o.id}`, o.thread_name);
        }
      } catch { /* 追記途中の行は次回更新時に再読込する */ }
    }
    codexNameIndexVersions.set(home.index, version);
  } catch { /* 一時的な読込失敗・書換えでも最後に取得できた名前を維持する */ }
}

// session_index に名前が無い codex セッション用: rollout の最初のユーザーメッセージから名前を作る
const codexAutoNames = new Map<string, string>();

export function codexNameFor(sid: string, path?: string): string {
  const account = rolloutById(sid)?.account ?? "main";
  const named = codexNames.get(`${account}:${sid}`);
  if (named) return named;
  const p = path ?? rolloutById(sid)?.path;
  if (!p) return sid;
  const cached = codexAutoNames.get(p);
  if (cached) return cached;
  try {
    const fd = openSync(p, "r");
    const buf = Buffer.alloc(262_144);
    const n = readSync(fd, buf, 0, 262_144, 0);
    closeSync(fd);
    for (const line of buf.toString("utf8", 0, n).split("\n").slice(0, 80)) {
      let o: any; try { o = JSON.parse(line); } catch { continue; }
      const pl = o?.payload;
      if (o?.type === "response_item" && pl?.type === "message" && pl.role === "user") {
        const t = (typeof pl.content === "string" ? pl.content
          : Array.isArray(pl.content) ? pl.content.map((x: any) => x.text ?? "").join(" ") : "").trim();
        if (t && !t.startsWith("<")) {  // <environment_context> や <recommended_plugins> 等のシステム注入は除外
          const name = t.replace(/\s+/g, " ").slice(0, 50);
          codexAutoNames.set(p, name);
          return name;
        }
      }
    }
  } catch {}
  codexAutoNames.set(sid, sid);  // 見つからなくても再走査しない
  return sid;
}

// `claude agents --json` はセッションが増えると 1 分前後かかることがある(実測 58〜88 秒)。
// poll() から同期的に呼ぶとポーリングごと詰まって一覧が空になるため、ssh の remote 系と
// 同じくキャッシュ + 独立タイマーに分離する。未登録のプロセスは ps から補う。
let lastClaudeRunning: { at: number; list: Session[] } = { at: 0, list: [] };

const CLAUDE_RUNNING_STALE_MS = 300_000;  // 取得に 1 分かかるので短いと表示が点滅する

let claudeRefreshInFlight = false;

let lastSlowAgentsWarn = 0;

// 登録前の信頼確認・MCP 承認でも画面を開けるよう、tty を持つ本体だけを拾う。
export function claudeProcesses(psOut: string): { pid: number; tty: string; ageS: number }[] {
  const out: { pid: number; tty: string; ageS: number }[] = [];
  for (const line of psOut.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m || m[3] === "??" || m[3] === "?") continue;
    const [exe, ...args] = m[4].split(/\s+/);
    if (basename(exe) !== "claude" && !exe.includes(".local/share/claude/versions/")) continue;
    if (args.some(a => /^(?:-p|--print)(?:=|$)/.test(a))) continue;
    // agents 等の管理コマンドやヘルパーは、端末があっても対話セッションではない。
    if (/^(agents|auth|login|logout|mcp|plugin|plugins|install|update|upgrade|doctor|setup-token|remote-control|serve|completion|config)$/.test(args[0] ?? "")) continue;
    if (args.some(a => /^(--help|-h|--version|-v)$/.test(a))) continue;
    out.push({ pid: Number(m[1]), tty: m[3], ageS: etimeSec(m[2]) });
  }
  return out;
}

const claudePendingCwdCache = new Map<number, string>();
export async function claudeRunning(): Promise<Session[]> {
  const procs = claudeProcesses(await psSnapshot());
  // await 中に agents の更新が完了することもあるため、合成直前にも pid を照合する。
  const registered = new Set(lastClaudeRunning.list.map(s => s.pid));
  const pending = procs.filter(p => !registered.has(p.pid));
  const alive = new Set(pending.map(p => p.pid));
  for (const pid of claudePendingCwdCache.keys())
    if (!alive.has(pid)) claudePendingCwdCache.delete(pid);
  const unknown = pending.filter(p => !claudePendingCwdCache.has(p.pid));
  if (unknown.length) {
    const out = await sh(["lsof", "-a", "-p", unknown.map(p => p.pid).join(","), "-d", "cwd", "-Fpn"]);
    let pid = 0;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && alive.has(pid)) claudePendingCwdCache.set(pid, line.slice(1));
    }
    // 取得失敗はキャッシュせず次回に再試行する。cwd が無くても画面は開ける。
  }
  const list = Date.now() - lastClaudeRunning.at < CLAUDE_RUNNING_STALE_MS
    ? lastClaudeRunning.list : [];
  const currentPids = new Set(lastClaudeRunning.list.map(s => s.pid));
  return [...list, ...pending.filter(p => !currentPids.has(p.pid)).map(p => {
    const cwd = claudePendingCwdCache.get(p.pid) ?? "";
    return {
      key: `claude:pid:${p.pid}`, agent: "claude" as const, sid: "",
      name: `${basename(cwd) || "Claude"} (起動中)`, cwd,
      status: "waiting", running: true, ...p,
    };
  })];
}

export async function refreshClaudeRunning(): Promise<void> {
  // 取得が 1 分かかる環境では、素朴なタイマーだと何十個も並走して事態が悪化する
  if (claudeRefreshInFlight) return;
  claudeRefreshInFlight = true;
  try {
    await refreshClaudeRunningInner();
  } finally {
    claudeRefreshInFlight = false;
  }
}

async function refreshClaudeRunningInner(): Promise<void> {
  const t0 = Date.now();
  // 各アカウントの取得は 30〜90 秒かかるため並列にする(実測)。
  const results = await Promise.all(CLAUDE_CONFIG_DIRS.map(async config => {
    const env = { ...process.env } as Record<string, string>;
    delete env.CLAUDE_CONFIG_DIR;
    if (!config.isDefault) env.CLAUDE_CONFIG_DIR = config.dir;
    const out = await sh(["claude", "agents", "--json"], undefined, undefined, env);
    try {
      const arr = JSON.parse(out);
      return Array.isArray(arr) ? arr.map(a => ({ ...a, sourceAccount: config.label })) : [];
    } catch { return []; }
  }));
  const elapsed = Date.now() - t0;
  // 遅いときだけ知らせる。毎回出すと遅い環境ではログが埋まる
  if (elapsed >= 5000 && Date.now() - lastSlowAgentsWarn > 60_000) {
    lastSlowAgentsWarn = Date.now();
    console.log(`claude agents: ${(elapsed / 1000).toFixed(1)}s (遅延。セッション数が多い可能性)`);
  }
  const byPid = new Map<number, any>();
  for (const a of results.flat()) if (!byPid.has(a.pid)) byPid.set(a.pid, a);
  // background の agent は pid が null。ps -p に混ぜると "Invalid process id" で
  // 全件の出力が空になり、全セッションが死亡扱いになる(2026-10-07)
  const arr = [...byPid.values()].filter(a => Number.isInteger(a.pid));
  // 空の結果でキャッシュを潰さない。取得失敗と「本当に 0 件」は区別できないため、
  // 消えるべきセッションは下の ps フィルタと有効期限切れに任せる
  if (!arr.length) return;
  const pids = arr.map(a => a.pid).join(",");
  const psOut = await sh(["ps", "-o", "pid=,tty=", "-p", pids]);
  const ttyByPid = new Map<number, string>();
  for (const l of psOut.trim().split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\S+)/);
    if (m) ttyByPid.set(Number(m[1]), m[2] === "??" ? "" : m[2]);
  }
  // ps に出てこない pid は既に死んでいる。claude agents の情報が古い場合に
  // 「実行中なのに tty も画面も無い」カードが残り続けるのを防ぐ
  const alive = arr.filter(a => ttyByPid.has(a.pid));
  const liveCwd = await liveCwdForMissing(alive);
  const list = alive.map(a => {
    let status: string = a.status ?? "idle";
    if (/wait|input|need/i.test(status)) status = "waiting";
    return {
      key: `claude:${a.sessionId}`,
      agent: "claude" as const,
      sid: a.sessionId,
      account: claudeAccountOf(a.sessionId) ?? a.sourceAccount,
      name: a.name || a.sessionId,
      // Claude アプリ側の表示名(ai-title)。識別名と併記する
      title: aiTitleForSid(a.sessionId),
      cwd: liveCwd.get(a.pid) ?? a.cwd,
      status,
      running: true,
      tty: ttyByPid.get(a.pid) ?? "",
      pid: a.pid,
      ageS: Math.max(0, Math.floor((Date.now() - a.startedAt) / 1000)),
    };
  });
  lastClaudeRunning = { at: Date.now(), list };
}

// claude agents の cwd は起動時の登録値のまま更新されない。起動後にプロジェクトの
// ディレクトリを移動すると存在しないパスを返し続け、そのカードからの複製起動が
// invalid cwd で失敗していた(2026-10-03、01_Nazo/02_Puzzle への移動後に5件)。
// プロセス自身の cwd は移動に追従するので、登録値が存在しないときだけ lsof で引き直す
const claudeLiveCwdCache = new Map<number, string>();
async function liveCwdForMissing(agents: any[]): Promise<Map<number, string>> {
  const missing = agents.filter(a => a.cwd && !existsSync(a.cwd));
  const alivePids = new Set(agents.map(a => a.pid));
  for (const pid of claudeLiveCwdCache.keys()) if (!alivePids.has(pid)) claudeLiveCwdCache.delete(pid);
  const todo = missing.filter(a => !claudeLiveCwdCache.has(a.pid)).map(a => a.pid);
  if (todo.length) {
    const out = await sh(["lsof", "-a", "-p", todo.join(","), "-d", "cwd", "-Fpn"]);
    let pid = 0;
    for (const l of out.split("\n")) {
      if (l.startsWith("p")) pid = Number(l.slice(1));
      else if (l.startsWith("n") && pid) claudeLiveCwdCache.set(pid, l.slice(1));
    }
  }
  const res = new Map<number, string>();
  for (const a of missing) {
    const c = claudeLiveCwdCache.get(a.pid);
    if (c && existsSync(c)) res.set(a.pid, c);
  }
  return res;
}

// `ps -axo` は全プロセスを舐めるため、常駐が多い環境では 1 回 0.3〜0.8 秒かかる
// (実測: 948 プロセスで最大 0.80s)。ポーリング 1 周で 2 回呼んでおり、
// Bun は単一スレッドなのでその間 API 応答も止まる(実測で最大 4 秒のブロック)。
// 1 周の中では同じ結果でよいので、短命キャッシュで共有する
let psCache: { at: number; out: string } = { at: 0, out: "" };

// pid → cwd。プロセスの cwd は変わらないので使い回せる
const codexCwdCache = new Map<number, string>();

// POLL_MS(2.5s)より長くする。短いと毎周期で期限切れになり、1周に2回ある
// 呼び出しの間でしか効かない(実測: 2000ms では codexRunning が 400ms のまま)。
// プロセスの増減は最大 5 秒遅れて見える。Claude の登録前検出・codex の検出・
// ssh の attach 判定で共有する
const PS_CACHE_MS = 5000;

export async function psSnapshot(): Promise<string> {
  if (Date.now() - psCache.at < PS_CACHE_MS) return psCache.out;
  const out = await sh(["ps", "-axo", "pid=,etime=,tty=,command="]);
  // 取得に失敗したときは前回値を残す(空にすると全セッションが消える)
  if (out) psCache = { at: Date.now(), out };
  return psCache.out;
}

// ps の etime を秒に直す。"12-04:00:54" / "1:02:03" / "05:12" の形が来る
function etimeSec(v: string): number {
  const m = v.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  const [, d, h, mi, sec] = m;
  return (Number(d ?? 0) * 86400) + (Number(h ?? 0) * 3600) + (Number(mi) * 60) + Number(sec);
}

export async function codexRunning(): Promise<Session[]> {
  const psOut = await psSnapshot();
  const procs: { pid: number; tty: string; sid: string; age: number }[] = [];
  for (const l of psOut.split("\n")) {
    // pid / etime(起動からの経過) / tty / コマンド
    const m = l.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[4];
    // codex は絶対パス(npm の vendor バイナリ)や `node .../bin/codex` の形でも起動する。
    // 実行ファイル名が codex であればよい。`codex exec`(非対話・agd の管理外)は除外する。
    const argv0 = cmd.split(/\s+/)[0];
    if (!/(^|\/)codex$/.test(argv0)) continue;
    // 対話セッションは必ず端末に紐づく。tty を持たないものは agd の管理対象外。
    // exec(非対話)のほか、ChatGPT アプリが常駐させる app-server / mcp-server /
    // code-mode-host なども入ってくるため、ここでまとめて弾く
    if (m[3] === "??") continue;
    // sandbox は実行中の codex が子として起こすヘルパー(ChatGPT.app 同梱)。
    // 対話セッションと同じ tty に出るため、除外しないと1つのセッションが
    // 2件に見え、f のジャンプ先が別のカードと入れ替わる(実際に踏んだ)
    if (/^\S*codex\s+(exec|e|app-server|mcp-server|exec-server|remote-control|completion|doctor|sandbox|login|logout)\b/.test(cmd)) continue;
    // `codex resume <sid>` はその sid のセッションを続けるので、コマンドラインの
    // 値をそのまま使える。
    //
    // 一方 `codex fork <sid>` の sid は「分岐元」であって、動いているのは別の
    // 新しいセッション。これを信じると分岐元の rollout を掴み、画面(tty 由来)と
    // ログ(sid 由来)が食い違ううえ、分岐元を持っていた別カードからも sid を
    // 奪って玉突きでズレる(実際にそうなっていた)。fork は cwd と起動時刻から
    // 逆引きする
    const sid = cmd.match(/\bresume\s+([0-9a-fA-F-]{36})\b/)?.[1] ?? "";
    procs.push({ pid: Number(m[1]), tty: m[3] === "??" ? "" : m[3], sid, age: etimeSec(m[2]) });
  }
  if (!procs.length) return [];
  // lsof は 0.2〜0.38 秒かかる(実測)。プロセスの cwd は起動後に変わらないので、
  // 未取得の pid があるときだけ引く。常駐している間は 2 回目以降ゼロコストになる
  const unknown = procs.map(p => p.pid).filter(pid => !codexCwdCache.has(pid));
  if (unknown.length) {
    const lsofOut = await sh(["lsof", "-a", "-p", unknown.join(","), "-d", "cwd", "-Fpn"]);
    let cur = 0;
    for (const l of lsofOut.split("\n")) {
      if (l.startsWith("p")) cur = Number(l.slice(1));
      else if (l.startsWith("n")) codexCwdCache.set(cur, l.slice(1));
    }
    // 引けなかった pid も記録して、毎周期の再試行を防ぐ
    for (const pid of unknown) if (!codexCwdCache.has(pid)) codexCwdCache.set(pid, "");
  }
  // 死んだ pid を溜め込まない
  if (codexCwdCache.size > 200) {
    const alive = new Set(procs.map(p => p.pid));
    for (const pid of codexCwdCache.keys()) if (!alive.has(pid)) codexCwdCache.delete(pid);
  }
  const cwdByPid = codexCwdCache;
  const now = Date.now() / 1000;
  const out: Session[] = [];
  const seenSid = new Set<string>();
  // 1つの tty に2つのセッションが載ることはない。除外し切れないヘルパーが
  // 現れても、f のジャンプ先が入れ替わらないようにここで塞ぐ
  const seenTty = new Set<string>();
  // node ラッパーと実体バイナリが両方 ps に出るため、tty を持つ方を優先して
  // 同一セッションを二重に数えない。
  //
  // さらに「新しいプロセス順」に並べる。同じ cwd で複数起動していると
  // rollout は cwd から逆引きするしかなく、rolloutByCwdExcluding は新しい順に
  // 配る。ps の並び順のまま処理すると、古いプロセスが新しい rollout を取って
  // 画面(tty 由来)とログ(sid 由来)が食い違う(実際にズレていた)。
  // 起動が新しいプロセスに新しい rollout を割り当てれば対応が揃う
  // 同じ tty に codex が複数出ることがある。/new で会話を切り替えると、元の
  // プロセスが子として新しい実体を起こすため(親 75815 → 子 10570 を実測)。
  // これは1つのセッションなので、tty ごとに「最も新しいもの」だけを残す。
  // 残さないと、余分な方が別セッションの rollout を先に取ってしまい、
  // 他の tty のカードが玉突きでズレる
  const byTty = new Map<string, typeof procs[number]>();
  for (const p of procs) {
    if (!p.tty) continue;
    const cur = byTty.get(p.tty);
    if (!cur || p.age < cur.age) byTty.set(p.tty, p);   // age が小さい = 新しい
  }
  const uniq = [...procs.filter(p => !p.tty), ...byTty.values()];
  // `codex resume <sid>` が持つ sid はそのプロセスのもの。cwd からの逆引きで他の
  // プロセスに渡さないよう、先に全部押さえておく(新しいプロセスが先に処理されるため、
  // 押さえないと resume 側が seenSid で弾かれてカードを乗っ取られる)
  const claimed = new Set(uniq.map(p => p.sid).filter(Boolean));
  for (const p of uniq.sort((a, b) =>
      ((b.tty ? 1 : 0) - (a.tty ? 1 : 0)) || (a.age - b.age))) {
    const cwd = cwdByPid.get(p.pid);
    if (!cwd) continue;
    // resume/fork はコマンドラインの sid を信頼する。それ以外は cwd から逆引き
    // p.age は ps の etime(起動からの経過秒)。起動時刻に直して突き合わせる
    const startedAt = p.age ? Date.now() / 1000 - p.age : 0;
    const excl = new Set([...seenSid, ...claimed]);
    if (p.sid) excl.delete(p.sid);
    // sid 無し(素の codex / fork)の rollout は必ず自分の起動より後に作られる。
    // codex は最初の送信まで rollout を作らないことがある(実測: 起動後 12 秒経っても
    // 無し)ため、年齢で猶予を切ると入力待ちのまま放置された新プロセスが既存
    // セッションの rollout を掴む。sid 無しは常に strict にして、無ければ pid キー
    const meta = (p.sid ? rolloutById(p.sid) : null) ?? rolloutByCwdExcluding(cwd, excl, startedAt, !p.sid);
    const sid = meta?.id ?? p.sid;
    if (sid && seenSid.has(sid)) continue;
    if (p.tty && seenTty.has(p.tty)) continue;
    if (sid) seenSid.add(sid);
    if (p.tty) seenTty.add(p.tty);
    const ageS = meta ? Math.max(0, Math.floor(now - meta.mtime)) : 0;
    out.push({
      key: `codex:${sid || `pid${p.pid}`}`,
      agent: "codex" as const,
      sid, account: meta?.account,
      name: meta ? codexNameFor(meta.id, meta.path) : `pid ${p.pid}`,
      cwd,
      status: meta && now - meta.mtime < BUSY_WINDOW_S ? "busy" : "idle",
      running: true,
      tty: p.tty,
      pid: p.pid,
      ageS,
    });
  }
  return out;
}

export function claudeRecent(excludeSids: Set<string>): Session[] {
  const out: Session[] = [];
  const byProject = new Map<string, ReturnType<typeof claudeTranscripts>[number]>();
  for (const c of claudeTranscripts()) {
    const dir = c.path.slice(0, c.path.lastIndexOf("/"));
    const best = byProject.get(dir);
    if (!best || c.mtime > best.mtime) byProject.set(dir, c);
  }
  const candidates = [...byProject.values()].filter(c => !excludeSids.has(c.sid));
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates.slice(0, RECENT_LIMIT)) {
    // cwd と要約を先頭部分から抽出
    let cwd = "", name = c.sid;
    try {
      const head = readHead(c.path, 200_000);
      const m = head.match(/"cwd":"([^"]+)"/);
      if (m) cwd = m[1];
      const s = head.match(/"type":"summary".*?"summary":"([^"]+)"/);
      if (s) name = s[1].slice(0, 60);
    } catch {}
    if (!cwd) continue;
    if (name === c.sid) name = historyPrompt(c.sid) || c.sid;
    out.push({
      key: `claude:${c.sid}`, agent: "claude", sid: c.sid, account: c.account, name, cwd,
      title: aiTitleOf(c.path),
      status: "resumable", running: false, tty: "",
      ageS: Math.floor((Date.now() - c.mtime) / 1000),
    });
  }
  return out;
}

let historyCache: Map<string, string> | null = null;

export function historyPrompt(sid: string): string {
  if (!historyCache) {
    historyCache = new Map();
    for (const config of CLAUDE_CONFIG_DIRS) try {
      const lines = readFileSync(config.history, "utf8").trim().split("\n");
      for (const l of lines) {
        try { const o = JSON.parse(l); if (o.sessionId && o.display) historyCache.set(o.sessionId, o.display); } catch {}
      }
    } catch {}
  }
  return (historyCache.get(sid) || "").replace(/\n/g, " ").slice(0, 60);
}

export function codexRecent(excludeSids: Set<string>): Session[] {
  const metas = [...rolloutEntries()]
    .filter(m => m.id && m.cwd && !excludeSids.has(m.id))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, RECENT_LIMIT);
  const now = Date.now() / 1000;
  return metas.map(m => ({
    key: `codex:${m.id}`, agent: "codex" as const, sid: m.id, account: m.account,
    name: codexNameFor(m.id, m.path), cwd: m.cwd,
    status: "resumable", running: false, tty: "",
    ageS: Math.max(0, Math.floor(now - m.mtime)),
  }));
}

// エージェントごとの会話ログの場所。agy は実ファイルではなく仮想パス(<db>#<id>)を返す
export function transcriptPathFor(agent: string, sid: string): string | null {
  if (!sid) return null;
  if (agent === "claude") return findClaudeTranscript(sid);
  if (agent === "agy") return agyConversationById(sid) ? agyVirtualPath(sid) : null;
  return rolloutById(sid)?.path ?? null;
}

// ---------------------------------------------------------------- Antigravity CLI(agy)
// agy は Go の単体バイナリなので、ps の実行ファイル名で拾える。会話は
// conversation_summaries.db から、`--conversation <id>` があればそれ、無ければ
// 作業フォルダと起動時刻で突き合わせる(codex の rollout 逆引きと同じ考え方)
const agyCwdCache = new Map<number, string>();

export function agyProcesses(psOut: string): { pid: number; tty: string; age: number; conversation: string }[] {
  const out: { pid: number; tty: string; age: number; conversation: string }[] = [];
  for (const l of psOut.split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m || m[3] === "??") continue;   // 対話セッションは必ず端末に紐づく
    const p = parseAgyProcess(m[4].split(/\s+/));
    if (!p) continue;
    out.push({ pid: Number(m[1]), tty: m[3], age: etimeSec(m[2]), conversation: p.conversation ?? "" });
  }
  return out;
}

export async function agyRunning(): Promise<Session[]> {
  const procs = agyProcesses(await psSnapshot());
  if (!procs.length) return [];
  const unknown = procs.map(p => p.pid).filter(pid => !agyCwdCache.has(pid));
  if (unknown.length) {
    const lsofOut = await sh(["lsof", "-a", "-p", unknown.join(","), "-d", "cwd", "-Fpn"]);
    let cur = 0;
    for (const l of lsofOut.split("\n")) {
      if (l.startsWith("p")) cur = Number(l.slice(1));
      else if (l.startsWith("n")) agyCwdCache.set(cur, l.slice(1));
    }
    for (const pid of unknown) if (!agyCwdCache.has(pid)) agyCwdCache.set(pid, "");
  }
  if (agyCwdCache.size > 200) {
    const alive = new Set(procs.map(p => p.pid));
    for (const pid of agyCwdCache.keys()) if (!alive.has(pid)) agyCwdCache.delete(pid);
  }
  const now = Date.now() / 1000;
  const out: Session[] = [];
  // 1 つの tty には 1 セッション。新しいプロセスから会話を割り当てる
  const byTty = new Map<string, typeof procs[number]>();
  for (const p of procs) {
    const cur = byTty.get(p.tty);
    if (!cur || p.age < cur.age) byTty.set(p.tty, p);
  }
  const uniq = [...byTty.values()].sort((a, b) => a.age - b.age);
  const claimed = new Set(uniq.map(p => p.conversation).filter(Boolean));
  const seen = new Set<string>();
  for (const p of uniq) {
    const cwd = agyCwdCache.get(p.pid);
    if (!cwd) continue;
    const startedAt = now - p.age;
    const excl = new Set([...seen, ...claimed]);
    if (p.conversation) excl.delete(p.conversation);
    const conv = (p.conversation ? agyConversationById(p.conversation) : undefined) ?? agyByCwd(cwd, startedAt, excl);
    const sid = conv?.id ?? p.conversation;
    if (sid && seen.has(sid)) continue;
    if (sid) seen.add(sid);
    out.push({
      key: `agy:${sid || `pid${p.pid}`}`,
      agent: "agy" as const,
      sid,
      name: sid ? agyNameFor(sid) : `pid ${p.pid}`,
      cwd,
      // 状態は agy 自身の記録(実行中か)を優先し、無ければ更新時刻で見る
      status: conv && (conv.busy || now - conv.mtime < BUSY_WINDOW_S) ? "busy" : "idle",
      running: true,
      tty: p.tty,
      pid: p.pid,
      ageS: conv ? Math.max(0, Math.floor(now - conv.mtime)) : 0,
    });
  }
  return out;
}

export function agyRecent(excludeSids: Set<string>): Session[] {
  const now = Date.now() / 1000;
  return agyConversations()
    .filter(c => c.cwd && !excludeSids.has(c.id))
    .slice(0, RECENT_LIMIT)
    .map(c => ({
      key: `agy:${c.id}`, agent: "agy" as const, sid: c.id,
      name: c.title || c.id.slice(0, 8), cwd: c.cwd,
      status: "resumable", running: false, tty: "",
      ageS: Math.max(0, Math.floor(now - c.mtime)),
    }));
}

// ---------------------------------------------------------------- git 情報(15秒キャッシュ)
const gitCache = new Map<string, { info: GitInfo | null; at: number }>();

export async function gitInfo(cwd: string): Promise<GitInfo | null> {
  const c = gitCache.get(cwd);
  if (c && Date.now() - c.at < 30_000) return c.info;
  // -uno: 未追跡ファイルの走査を省く(大リポジトリで status が数秒かかるのを防ぐ)
  const out = await sh(["git", "-C", cwd, "status", "--porcelain", "--branch", "-uno"]);
  let info: GitInfo | null = null;
  if (out) {
    const lines = out.trimEnd().split("\n");
    const head = lines[0] ?? "";
    const bm = head.match(/^## ([^.\s]+(?:[^\s]*)?)/);
    let branch = bm ? bm[1].split("...")[0] : "";
    if (head.includes("HEAD (no branch)")) branch = "(detached)";
    const ahead = Number(head.match(/ahead (\d+)/)?.[1] ?? 0);
    const behind = Number(head.match(/behind (\d+)/)?.[1] ?? 0);
    info = { branch, dirty: lines.length - 1, ahead, behind };
  }
  gitCache.set(cwd, { info, at: Date.now() });
  return info;
}

const keyAssign = new Map<string, string>();  // "agent:sid:pid" → 確定済みカードキー

// 同一セッションIDを複数プロセスで開いている場合(resume引き継ぎ直後など)のキー衝突対策。
// 重要: 一度プロセス(pid)に割り当てたキーは、そのプロセスが生きている限り変えない。
// (元プロセス終了時に新プロセスのキーが SID#PID → SID に変わると、カードの同一性が
//  飛んで位置・選択・表示が入れ替わったように見えるため)
export function assignStableKeys(running: Session[]) {
  const live = new Set(running.map(s => `${s.agent}:${s.sid}:${s.pid}`));
  for (const k of keyAssign.keys()) if (!live.has(k)) keyAssign.delete(k);
  const groups = new Map<string, Session[]>();
  for (const s of running) {
    const g = groups.get(s.key);
    if (g) g.push(s); else groups.set(s.key, [s]);
  }
  for (const g of groups.values()) {
    const used = new Set<string>();
    // 既に割当済みのプロセスはそのキーを維持
    for (const s of g) {
      const id = `${s.agent}:${s.sid}:${s.pid}`;
      const prior = keyAssign.get(id);
      if (prior) { s.key = prior; used.add(prior); }
    }
    // 未割当は「最古がベースキー(空いていれば)、それ以外は #pid」
    const unassigned = g.filter(s => !keyAssign.has(`${s.agent}:${s.sid}:${s.pid}`))
      .sort((a, b) => (b.ageS - a.ageS) || ((a.pid ?? 0) - (b.pid ?? 0)));
    for (const s of unassigned) {
      const base = s.key;
      const assigned = used.has(base) ? `${base}#${s.pid ?? 0}` : base;
      s.key = assigned;
      used.add(assigned);
      keyAssign.set(`${s.agent}:${s.sid}:${s.pid}`, assigned);
    }
  }
}

// 長時間ログ更新の無い claude の busy はゾンビ表示とみなして idle に補正(#4)。
// 長いツール実行中(書き込みなし)の誤判定を避けるため閾値は10分と長めに取る
export function fixZombieBusy(running: Session[]) {
  for (const s of running) {
    if (s.agent !== "claude" || !s.sid || s.status !== "busy") continue;
    const p = findClaudeTranscript(s.sid);
    if (!p) continue;
    try { if (Date.now() - statSync(p).mtimeMs > 10 * 60_000) s.status = "idle"; } catch {}
  }
}

// 画面から選択プロンプトを検出。codex はこれで waiting 判定も行う
export function applyPrompts(running: Session[], screens: Map<string, string>) {
  for (const s of running) {
    const p = detectPrompt(screens.get(s.tty));
    // AskUserQuestion はトランスクリプトに構造化されて残る。ラベルが幅で切れず、
    // 横並びパネルの文字も混ざらず、description と multiSelect まで取れるので、
    // 取れた場合は常にこちらを正とする。
    //
    // ただし「画面にも選択プロンプトが出ている」ことは条件に残す。転記だけを
    // 根拠にすると、応答直後でまだ tool_result が書かれていない一瞬に、待機して
    // いないセッションへボタンを出してしまう(実際に踏んだ)。
    const ask = s.agent === "claude" && s.sid && p?.options.length
      ? askPromptForSid(s.sid, p.options.map(o => o.label))
      : null;
    // 選択の実行はキー送信なので、カーソル位置だけは画面の値を使う。
    //
    // 画面がスクロールしていたり幅が狭いと、見えている選択肢が転記より少ない
    // ことがある。以前は件数一致を条件にしていたため、その場合に転記を捨てて
    // 幅切れしたラベルを使っていた。件数がずれてもラベルは転記が正しいので採る。
    // ただしカーソル位置は「画面に見えている範囲での位置」なので、転記の件数に
    // 対して外れることがある。範囲外なら先頭に倒す(誤った行を選ぶより安全)
    // extras(Chat about this / Submit など)は転記に現れないため、
    // 転記を採用するときも画面側の値を引き継ぐ
    const cursor = p?.cursorIndex ?? 0;
    const merged = ask
      ? { ...ask, cursorIndex: cursor < ask.options.length ? cursor : 0, extras: p?.extras }
      : p;
    if (!merged) continue;
    s.prompt = merged;
    // 誤検出防止: waiting への昇格は「番号付き選択肢」または「codexのカーソル選択」のみ
    const confident = merged.kind === "numbered" || (s.agent === "codex" && merged.kind === "cursor");
    if (confident && s.status === "idle") s.status = "waiting";
  }
}

// 移動前後や別ホームに同じ sid がある場合は、最後に更新されたログへ揃える。
export function rolloutEntries() {
  const latest = new Map<string, RolloutMeta>();
  for (const m of rolloutCache.values()) {
    const best = latest.get(m.id);
    if (!best || m.mtime > best.mtime) latest.set(m.id, m);
  }
  return latest.values();
}
