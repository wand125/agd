// tmux・iTerm2・Terminal.app の画面取得と端末操作を扱う。
// ヘルパーや端末の起動は関数を明示的に呼び出したときだけ行う。
// ---------------------------------------------------------------- 画面キャプチャ
// tmux の実体パス。GUI(app バンドル)から起動されると PATH が
// /usr/bin:/bin:/usr/sbin:/sbin まで削られ、Homebrew の tmux を見つけられない。
// 素の "tmux" だと tmux 内のセッションだけ画面が真っ白になるので実体を探して覚える。
import { statSync, existsSync } from "fs";
import { type TmuxPane, parseTmuxPanes, TMUX_PANE_FORMAT } from "./screen";
import { sh, osascriptResult, shStrict, runCommand } from "./proc";
import { join } from "path";
import { SCROLLBACK, OSASCRIPT_TIMEOUT_MS, USE_TMUX, claudeConfigDirByLabel, codexHomeByLabel } from "./config";
import { type RemoteHost } from "./remote";

const TMUX_CANDIDATES = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"];

let tmuxBinCache: string | undefined;

export function tmuxBin(): string {
  if (tmuxBinCache === undefined)
    tmuxBinCache = TMUX_CANDIDATES.find(p => { try { return statSync(p).isFile(); } catch { return false; } }) ?? "tmux";
  return tmuxBinCache;
}

async function tmuxPanes(): Promise<TmuxPane[]> {
  return parseTmuxPanes(await sh([tmuxBin(), "list-panes", "-a", "-F", TMUX_PANE_FORMAT]));
}

// ---- iTerm2 Python API ヘルパー(色付き画面取得。使えないときは AppleScript にフォールバック) ----
const itermScreens = new Map<string, { text: string; at: number }>();

const stalledTtys = new Map<string, number>();

const ITERM_STALL_MS = 60_000;

let itermHelperOk = false;

let helperProc: ReturnType<typeof Bun.spawn> | null = null;

const helperOps = new Map<number, (r: { ok: boolean; error?: string }) => void>();

let helperOpSeq = 0;

export function isTtyStalled(tty: string): boolean {
  const until = stalledTtys.get(tty);
  if (!until) return false;
  if (until > Date.now()) return true;
  stalledTtys.delete(tty);
  console.log(`iterm2 tty ${tty}: stall cleared`);
  return false;
}

function markTtyStalled(tty: string) {
  const wasStalled = isTtyStalled(tty);
  stalledTtys.set(tty, Date.now() + ITERM_STALL_MS);
  if (!wasStalled) console.log(`iterm2 tty ${tty}: stalled 60s (osascript timeout)`);
}

// ヘルパー経由の操作(focus/send/key/close)。ms級で応答し Apple Events 渋滞と無縁。
// 使えないとき(未接続・タイムアウト)は null を返し、呼び元が AppleScript にフォールバックする
function helperOp(op: string, params: Record<string, unknown>): Promise<{ ok: boolean; error?: string } | null> {
  if (!itermHelperOk || !helperProc?.stdin) return Promise.resolve(null);
  return new Promise(res => {
    const id = ++helperOpSeq;
    helperOps.set(id, res);
    try {
      (helperProc!.stdin as any).write(JSON.stringify({ id, op, ...params }) + "\n");
      (helperProc!.stdin as any).flush?.();
    } catch { helperOps.delete(id); res(null); return; }
    setTimeout(() => { if (helperOps.delete(id)) res(null); }, 4000);
  });
}

// retryMs は失敗のたびに倍にする。接続できたら 5 秒に戻す(戻さないと
// 一度こじれただけで以後ずっと 60 秒待ちになり、その間フォールバックが走る)
export function startItermHelper(retryMs = 5000) {
  const py = join(import.meta.dir, ".venv", "bin", "python");
  const script = join(import.meta.dir, "iterm_capture.py");
  if (!existsSync(py) || !existsSync(script)) return;
  try {
    const p = Bun.spawn([py, script], { stderr: "ignore", stdin: "pipe" });
    helperProc = p;
    (async () => {
      const reader = p.stdout.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value);
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            try {
              const msg = JSON.parse(line);
              if (msg.type === "screens") {
                itermHelperOk = true;
                const at = Date.now();
                for (const [tty, text] of Object.entries(msg.screens))
                  itermScreens.set(tty, { text: text as string, at });
              } else if (msg.type === "status") {
                itermHelperOk = !!msg.ok;
                if (!msg.ok) console.error("iterm2 helper:", msg.error);
                else { console.log("iterm2 helper: connected (color capture + ops)"); retryMs = 5000; }
              } else if (msg.type === "op") {
                const cb = helperOps.get(msg.id);
                if (cb) { helperOps.delete(msg.id); cb({ ok: !!msg.ok, error: msg.error }); }
              }
            } catch {}
          }
        }
      } catch {}
      await p.exited;
      itermHelperOk = false;
      helperProc = null;
      console.error(`iterm2 helper exited — ${Math.round(retryMs / 1000)}s 後に再接続`);
      setTimeout(() => startItermHelper(Math.min(retryMs * 2, 60_000)), retryMs);
    })();
  } catch {}
}

const ITERM_SCREEN_PREFIX = "__AGD_SCREEN__";

// ---- Terminal.app(標準ターミナル)対応 ----
// 検出は claude agents + ps なのでターミナルの種類を問わないが、画面取得と
// 操作は iTerm2 の AppleScript に依存しており、Terminal.app のセッションは
// 「一覧には出るが中身が見えず操作もできない」状態だった。
//
// tmux の中で動いていれば種類を問わず完全に扱えるので、そちらが本筋
// (README 参照)。これは tmux を使わない場合の受け皿。
//
// contents は「いま見えている範囲」で、シェルが待機中だと空になる。
// history はスクロールバックを含み中身が取れる(実測)ので history を使う。
const TERMINAL_CAPTURE_SCRIPT = `
on run argv
  set target to item 1 of argv
  with timeout of 2 seconds
    tell application "Terminal"
      repeat with w in windows
        repeat with i from 1 to (count of tabs of w)
          if (tty of (tab i of w)) is target then
            return "${ITERM_SCREEN_PREFIX}" & (history of (tab i of w))
          end if
        end repeat
      end repeat
    end tell
  end timeout
  return ""
end run`;

// Terminal.app へ文字を送る。iTerm の "write text" に相当するのは
// do script … in tab で、これは既存タブの標準入力に一行流し込む。
//
// System Events の keystroke でも送れるが、osascript にアクセシビリティ権限が
// 無いと 1002 で拒否される(このマシンで実測)。do script は権限不要で通るので
// そちらを使う。ただし「一行を流す」ものなので、名前付きキー(Escape/Up など)は
// 送れない。キー操作が要る場合は tmux 内で動かす必要がある
const TERMINAL_WRITE_SCRIPT = `
on run argv
  set target to item 1 of argv
  set body to item 2 of argv
  with timeout of 2 seconds
    tell application "Terminal"
      repeat with w in windows
        repeat with i from 1 to (count of tabs of w)
          if (tty of (tab i of w)) is target then
            do script body in (tab i of w)
            return "ok"
          end if
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

// フォーカス(前面に出す)
const TERMINAL_FOCUS_SCRIPT = `
on run argv
  set target to item 1 of argv
  with timeout of 2 seconds
    tell application "Terminal"
      repeat with w in windows
        repeat with i from 1 to (count of tabs of w)
          if (tty of (tab i of w)) is target then
            set selected tab of w to (tab i of w)
            set index of w to 1
            activate
            return "ok"
          end if
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

const ITERM_CAPTURE_SCRIPT = `
on run argv
  set target to item 1 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if tty of s is target then
              return "${ITERM_SCREEN_PREFIX}" & (text of s)
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return ""
end run`;

// tty → tmux ペイン位置("work:3.0")。captureScreens が毎サイクル tmuxPanes() を
// 引くので、その結果をここに残して poll() から使い回す(list-panes を二度叩かないため)
const tmuxTargetByTty = new Map<string, string>();

// このホストに手元から ssh するときの宛先名。ポートフォワード越しに見ている
// ブラウザへ渡し、attach コマンドの ssh 先として使わせる。
// AGD_SSH_HOST で上書きできる(~/.ssh/config のエイリアスを使いたい場合など)。
let sshHostCache: string | undefined;

export async function sshHostName(): Promise<string> {
  if (sshHostCache !== undefined) return sshHostCache;
  const env = (process.env.AGD_SSH_HOST || "").trim();
  if (env) return (sshHostCache = env);
  // 手元のマシンとこのホストでユーザー名が違うのが普通。名前だけ渡すと
  // 手元のユーザー名で ssh してしまい弾かれるので、必ず user@ を付ける
  // (実際に Permission denied を踏んだ)
  const user = (await sh(["/usr/bin/id", "-un"])).trim();
  const at = user ? `${user}@` : "";
  // ローカル名(.local)より tailnet 名の方が外から届きやすいので優先する
  const ts = (await sh(["/bin/sh", "-c",
    "tailscale status --json 2>/dev/null | /usr/bin/python3 -c "
    + "'import json,sys;print(json.load(sys.stdin)[\"Self\"][\"DNSName\"].split(\".\")[0])' 2>/dev/null"])).trim();
  if (ts) return (sshHostCache = at + ts);
  const hn = (await sh(["hostname", "-s"])).trim();
  return (sshHostCache = hn ? at + hn : "localhost");
}

export async function captureScreens(ttys: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const panes = await tmuxPanes();
  const paneByTty = new Map(panes.map(p => [p.tty, p]));
  tmuxTargetByTty.clear();
  altScreenTtys.clear();
  for (const p of panes) if (p.alt) altScreenTtys.add(p.tty);
  // target は "work:3.0" 形式のまま保持する。セッション名だけだと attach 後に
  // 「最後に見ていたウィンドウ」が開いてしまい、目的のペインに着かない
  for (const p of panes) if (p.target) tmuxTargetByTty.set(p.tty, p.target);
  const need = new Set(ttys.filter(Boolean));
  // tmux ペインは capture-pane で
  const tmuxTargets = [...need].filter(t => paneByTty.has(t));
  await Promise.all(tmuxTargets.map(async t => {
    const p = paneByTty.get(t)!;
    // 遡る行数。カード内を上にスクロールして過去の出力を追えるようにする
    const text = await sh([tmuxBin(), "capture-pane", "-p", "-e", "-t", p.paneId, "-S", `-${SCROLLBACK}`]);
    if (text) result.set(t, text.trimEnd());
  }));
  // tmux 以外でタイムアウトした tty だけを一時除外し、他の Apple Events を巻き添えにしない
  const itermNeed = [...need].filter(t => !paneByTty.has(t) && !isTtyStalled(t));
  // Python API ヘルパーの新鮮なデータがあれば優先(色付き)
  for (const t of itermNeed) {
    if (result.has(t)) continue;
    const cached = itermScreens.get(t);
    // 空の値は入れない。iTerm に無い tty(Terminal.app など)もヘルパーは
    // 空文字で返すため、そのまま入れると「取得済み」とみなされて
    // 後段の Terminal.app フォールバックに落ちない
    if (cached && cached.text && Date.now() - cached.at < 15_000) result.set(t, cached.text);
  }
  // AppleScript 取得はヘルパーが死んでいるときだけのフォールバック。
  // ヘルパー稼働中に毎サイクル併走させると iTerm2 の Apple Events が渋滞し、
  // フォーカスやキー送信まで遅くなる(iTerm2外のターミナルはどのみち取得不能)
  if (!itermHelperOk) {
    // 一括取得だと停止 tty を特定できないため直列に取得し、その tty だけを隔離する
    for (const tty of itermNeed) {
      if (result.has(tty)) continue;
      const r = await osascriptResult(ITERM_CAPTURE_SCRIPT, [`/dev/${tty}`]);
      if (r.timedOut) {
        markTtyStalled(tty);
        continue;
      }
      if (r.out.startsWith(ITERM_SCREEN_PREFIX))
        result.set(tty, r.out.slice(ITERM_SCREEN_PREFIX.length).trimEnd());
    }
  }
  // iTerm でも tmux でもない tty は Terminal.app を当たる。
  //
  // ただしヘルパーが生きている間は行わない。ヘルパーは2秒ごとに全 iTerm
  // セッションを返すので、取りこぼしは一時的なもの。ここで直列に osascript を
  // 投げると、1件あたり最大3秒 × 未取得の件数だけポーリングが止まり、
  // タイムアウトで stall 判定まで入って画面が60秒固まる(実測で1つの tty に
  // 97回 stall が出ていた)。Terminal.app を使うのはヘルパーが無いときだけでよい
  if (itermHelperOk) return result;
  // ヘルパーが無いときだけ来る。件数が多いと直列では待ち時間が積み上がるので
  // 並列で投げ、さらに1周期あたりの件数を絞る(取り切れなくても次の周期で拾う)
  const todo = itermNeed.filter(t => !result.has(t)).slice(0, 8);
  await Promise.all(todo.map(async tty => {
    const r = await osascriptResult(TERMINAL_CAPTURE_SCRIPT, [`/dev/${tty}`]);
    if (r.timedOut) { markTtyStalled(tty); return; }
    if (r.out.startsWith(ITERM_SCREEN_PREFIX))
      result.set(tty, r.out.slice(ITERM_SCREEN_PREFIX.length).trimEnd());
  }));
  return result;
}

// ---------------------------------------------------------------- 入力送信 / フォーカス / resume
const ITERM_WRITE_SCRIPT = `
on run argv
  set target to item 1 of argv
  set msg to item 2 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if tty of s is target then
              tell s to write text msg
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

export async function sendToTty(tty: string, text: string): Promise<string> {
  // テキストと Enter は必ず分離して間隔を空けて送る。
  // 一体で送ると TUI のペースト判定次第で末尾改行が「送信」にならないことがある。
  // 複数行はブラケットペーストで包む(素のまま送ると改行ごとに送信されてしまう)。
  const payload = text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text;
  const panes = await tmuxPanes();
  const pane = panes.find(p => p.tty === tty);
  if (pane) {
    await sh([tmuxBin(), "send-keys", "-t", pane.paneId, "-l", payload]);
    await Bun.sleep(150);
    await sh([tmuxBin(), "send-keys", "-t", pane.paneId, "Enter"]);
    return "ok(tmux)";
  }
  const viaApi = await helperOp("send", { tty, text });
  // ヘルパーは iTerm のセッションしか知らないため、Terminal.app の tty には
  // "session not found" を返す。ここで打ち切ると後段のフォールバックに
  // 落ちないので、成功したときだけ返す
  if (viaApi?.ok) return "ok(api)";
  if (isTtyStalled(tty)) return "error: timeout";
  const r = await shStrict(["osascript", "-", `/dev/${tty}`, "text", payload], ITERM_KEY_SCRIPT, OSASCRIPT_TIMEOUT_MS);
  if (r === "error: timeout") markTtyStalled(tty);
  // iTerm に無ければ Terminal.app を当たる。do script は一行を流し込むので
  // 本文と Enter を分ける必要がない(この時点で送信完了)
  if (!r.startsWith("ok")) {
    const term = await shStrict(["osascript", "-", `/dev/${tty}`, text], TERMINAL_WRITE_SCRIPT, OSASCRIPT_TIMEOUT_MS);
    if (term.startsWith("ok")) return "ok(terminal)";
    return r;
  }
  await Bun.sleep(150);
  const enter = await shStrict(["osascript", "-", `/dev/${tty}`, "enter", ""], ITERM_KEY_SCRIPT, OSASCRIPT_TIMEOUT_MS);
  if (enter === "error: timeout") markTtyStalled(tty);
  return enter;
}

// 生キー送信(数字選択・y/n・Enter・Esc)。Enter を付けない
const ITERM_KEY_SCRIPT = `
on run argv
  set theTarget to item 1 of argv
  set theKind to item 2 of argv
  set thePayload to item 3 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if tty of s is theTarget then
              if theKind is "enter" then
                tell s to write text ""
              else if theKind is "escape" then
                tell s to write text (character id 27) newline NO
              else if theKind is "csi" then
                tell s to write text ((character id 27) & "[" & thePayload) newline NO
              else if theKind is "tab" then
                tell s to write text (character id 9) newline NO
              else
                tell s to write text thePayload newline NO
              end if
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

// Space は設定フォームのチェックボックス切り替えに要る。名前付きで扱わないと
// send-keys -l で "Space" という文字列がそのまま打ち込まれる
const NAMED_KEYS = new Set(["Enter", "Escape", "Up", "Down", "Left", "Right", "Tab", "ShiftTab", "Space"]);

const CSI_MAP: Record<string, string> = { Up: "A", Down: "B", Right: "C", Left: "D", ShiftTab: "Z" };

export async function sendKeyToTty(tty: string, key: string): Promise<string> {
  const panes = await tmuxPanes();
  const pane = panes.find(p => p.tty === tty);
  if (pane) {
    if (key === "ShiftTab") await sh([tmuxBin(), "send-keys", "-t", pane.paneId, "BTab"]);
    else if (NAMED_KEYS.has(key)) await sh([tmuxBin(), "send-keys", "-t", pane.paneId, key]);
    else await sh([tmuxBin(), "send-keys", "-t", pane.paneId, "-l", key]);
    return "ok(tmux)";
  }
  const viaApi = await helperOp("key", { tty, keys: [key] });
  if (viaApi) return viaApi.ok ? "ok(api)" : "error: " + (viaApi.error ?? "helper");
  let kind = "text", payload = key;
  if (key === "Enter") kind = "enter";
  else if (key === "Escape") kind = "escape";
  else if (key === "Tab") kind = "tab";
  else if (key === "Space") payload = " ";   // text として空白1文字を打つ
  else if (CSI_MAP[key]) { kind = "csi"; payload = CSI_MAP[key]; }
  if (isTtyStalled(tty)) return "error: timeout";
  const r = await shStrict(["osascript", "-", `/dev/${tty}`, kind, payload], ITERM_KEY_SCRIPT, OSASCRIPT_TIMEOUT_MS);
  if (r === "error: timeout") markTtyStalled(tty);
  return r;
}

// キー列を順に送る(カーソル選択: Down×n → Enter など)
export async function sendKeysToTty(tty: string, keys: string[]): Promise<string> {
  const seq = keys.slice(0, 20);
  // tmux ペインでなければヘルパーに列ごと渡す(1往復・タイミングはヘルパー側で管理)
  const panes = await tmuxPanes();
  if (!panes.some(p => p.tty === tty)) {
    const viaApi = await helperOp("key", { tty, keys: seq });
    if (viaApi) return viaApi.ok ? "ok(api)" : "error: " + (viaApi.error ?? "helper");
  }
  let last = "ok";
  for (const k of seq) {
    last = await sendKeyToTty(tty, k);
    if (last === "error: timeout") break;
    await Bun.sleep(120);
  }
  return last;
}

// セッション終了(タブ/ペインを閉じる)
const ITERM_CLOSE_SCRIPT = `
on run argv
  set theTarget to item 1 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if tty of s is theTarget then
              close s
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

export async function closeTty(tty: string): Promise<string> {
  const panes = await tmuxPanes();
  const pane = panes.find(p => p.tty === tty);
  if (pane) {
    await sh([tmuxBin(), "kill-pane", "-t", pane.paneId]);
    return "ok(tmux)";
  }
  const viaApi = await helperOp("close", { tty });
  if (viaApi) return viaApi.ok ? "ok(api)" : "error: " + (viaApi.error ?? "helper");
  return shStrict(["osascript", "-", `/dev/${tty}`], ITERM_CLOSE_SCRIPT, OSASCRIPT_TIMEOUT_MS);
}

const ITERM_FOCUS_SCRIPT = `
on run argv
  set target to item 1 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if tty of s is target then
              tell t to select
              tell s to select
              set index of w to 1
              activate
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end timeout
  return "not found"
end run`;

export async function focusTty(tty: string): Promise<string> {
  const viaApi = await helperOp("focus", { tty });
  if (viaApi && viaApi.ok) return "ok(api)";
  const r = (await sh(["osascript", "-", `/dev/${tty}`], ITERM_FOCUS_SCRIPT, OSASCRIPT_TIMEOUT_MS)).trim();
  if (r.startsWith("ok")) return r;
  // iTerm に無ければ Terminal.app を当たる
  return (await sh(["osascript", "-", `/dev/${tty}`], TERMINAL_FOCUS_SCRIPT, OSASCRIPT_TIMEOUT_MS)).trim() || "not found";
}

// 注意: activate は入れない(起動のたびにブラウザからフォーカスを奪わないため)。
// ターミナルへ移動したいときは ⌖/f のジャンプ(focus API)を使う
const ITERM_NEWTAB_SCRIPT = `
on run argv
  set cmd to item 1 of argv
  with timeout of 2 seconds
    tell application "iTerm2"
      if (count of windows) is 0 then
        create window with default profile
      else
        tell current window to create tab with default profile
      end if
      tell current session of current window to write text cmd
    end tell
  end timeout
end run`;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// tmux が実在するか。PATH は当てにならないので tmuxBin() の解決結果で判断する
function hasTmux(): boolean { return tmuxBin() !== "tmux"; }

// tmux セッション名。ペイン単位で使い捨てるのではなく、agd から起こしたものは
// agd-<連番> という独立セッションにする(名前が衝突すると attach 先が紛れるため)
let tmuxSeq = 0;

function nextTmuxName(): string {
  // 秒 + 連番。再起動をまたいでも既存名と当たりにくい
  return `agd-${Math.floor(Date.now() / 1000).toString(36)}${(tmuxSeq++).toString(36)}`;
}

// agent 起動コマンドを tmux 内で走らせる形に包む。
// 終了後すぐペインが消えると落ちた理由が読めないので、シェルを残して確認できるようにする
function wrapTmux(inner: string, name = nextTmuxName()): string {
  if (!USE_TMUX || !hasTmux()) return inner;
  // 起動されるターミナル側も PATH が細い場合があるため tmux は絶対パスで呼ぶ
  return `${tmuxBin()} new-session -s ${shq(name)} ${shq(inner + "; exec $SHELL")}`;
}

// iTerm を経由せず、tmux セッションだけを detached で起こす。
//
// GUI ログインしていない(ヘッドレス)環境では iTerm が起動できず、
// AppleScript の "create window" が用語辞書を引けずに構文エラーになる。
// 見えるタブは作れないが、agd が扱うのは tmux セッションなので、
// detached で起こせば一覧にも出るし送信・画面取得もできる。
async function openDetachedTmux(inner: string): Promise<string> {
  if (!hasTmux()) return "error: tmux が無いため端末を開けません";
  const name = nextTmuxName();
  // -d で作ると tmux は default-size(既定 80x24)を使う。TUI はその幅で
  // 描画するため、あとから広い端末で attach しても入力欄が画面外に出たままになる
  // (実測: 80x24 のまま追従しない)。作成時に広めに取り、window-size latest で
  // 以後は attach したクライアントに合わせる
  const r = await runCommand([tmuxBin(), "new-session", "-d", "-s", name,
    "-x", "200", "-y", "50", `${inner}; exec $SHELL`]);
  await sh([tmuxBin(), "set-option", "-t", name, "window-size", "latest"]);
  if (r.err.trim()) return "error: " + r.err.trim().split("\n")[0].slice(0, 200);
  return `ok(tmux:${name})`;
}

// 端末で起動する。GUI が使えるなら iTerm に新規タブ、駄目なら tmux detached。
// 呼び出し側から見た成否の伝え方は同じ("ok…" か "error: …")
async function openInTerminal(inner: string): Promise<string> {
  const r = await shStrict(["osascript", "-", wrapTmux(inner)], ITERM_NEWTAB_SCRIPT, OSASCRIPT_TIMEOUT_MS);
  if (!r.startsWith("error")) return r;
  const fallback = await openDetachedTmux(inner);
  // どちらも駄目なら、最初の(より原因に近い)エラーを返す
  return fallback.startsWith("error") ? r : fallback;
}

// fork=true: 会話履歴を引き継ぎつつ新しいセッションIDに分岐する。
// 素の resume で複製すると両プロセスが同一トランスクリプトに追記してログが交錯するため、
// 実行中セッションの複製(Ctrl+C)は必ず fork を使う
export async function openResume(agent: string, sid: string, cwd: string, fork = false, account?: string): Promise<string> {
  const q = shq;
  // agy には分岐(fork)が無いので、複製でも同じ会話を再開する
  const inner = agent === "claude"
    ? `cd ${q(cwd)} && ${claudeCommand(account)} --resume ${q(sid)}${fork ? " --fork-session" : ""}`
    : agent === "agy" ? `cd ${q(cwd)} && agy --conversation ${q(sid)}`
    : `cd ${q(cwd)} && ${codexCommand(account)} ${fork ? "fork" : "resume"} ${q(sid)}`;
  return await openInTerminal(inner);
}

// ---------------------------------------------------------------- 新規セッション起動
function claudeCommand(account?: string): string {
  const config = claudeConfigDirByLabel(account);
  // tmux サーバー側に別アカウントの環境変数が残っていても既定へ戻す。
  return config.isDefault ? "env -u CLAUDE_CONFIG_DIR claude" : `CLAUDE_CONFIG_DIR=${shq(config.dir)} claude`;
}

export function codexCommand(account?: string, bin = "codex"): string {
  const home = codexHomeByLabel(account);
  const b = bin === "codex" ? "codex" : shq(bin);
  // 起動元に別アカウントの環境変数が残っていても既定へ戻す。
  return home.isDefault ? `env -u CODEX_HOME ${b}` : `CODEX_HOME=${shq(home.dir)} ${b}`;
}

// launch は起動プリセット(launch-profiles.ts)が組み立てた実行ファイルと引数。
// API の入力をここへ直接通さないこと(引数は shq で 1 つずつ包むが、中身はプリセット側で決める)
// detached=true: iTerm のタブを開かず、tmux セッションだけを裏で起こす（一覧・送信・画面取得はタブありと同じ。
// 見たくなったら tmux attach かカードのジャンプで開く）。TaskDesk のタスク管理エージェントなど、人が見ない常駐用
export async function openNew(agent: string, cwd: string, account?: string, launch?: { bin: string; args: string[] }, detached = false): Promise<string> {
  const cmd = agent === "codex"
    ? codexCommand(account, launch?.bin) + (launch ? launch.args.map(a => " " + shq(a)).join("") : "")
    : agent === "agy" ? "agy"
    : claudeCommand(account);
  const inner = `cd ${shq(cwd)} && ${cmd}`;
  if (detached) return await openDetachedTmux(inner);
  // sh() は終了コードも stderr も捨てるため、iTerm が開けなくても "ok" を
  // 返していた(GUI ログインしていないヘッドレス環境では必ず失敗する)
  return await openInTerminal(inner);
}

// リモートの tmux セッションに attach する新規タブを開く。
// これがあるとリモートのカードからも f(ジャンプ)が使えるようになる。
export async function openRemoteAttach(h: RemoteHost, tmuxSession: string): Promise<string> {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const path = h.path ?? "$HOME/.local/bin";
  // リモート側の PATH を通してから attach(非対話シェルは .bashrc を読まないため)
  const inner = `export PATH=${path}:$PATH; tmux attach -t ${q(tmuxSession)}`;
  const cmd = `ssh ${q(h.host)} -t ${q(inner)}`;
  // openNew と同じ理由で shStrict を使う(失敗を "ok" として返さない)
  return await shStrict(["osascript", "-", cmd], ITERM_NEWTAB_SCRIPT, OSASCRIPT_TIMEOUT_MS);
}

export function tmuxTargetForTty(tty: string) { return tmuxTargetByTty.get(tty); }
// 代替画面で動いている tmux ペインの tty(captureScreens のたびに更新)
const altScreenTtys = new Set<string>();
export function isAltScreenTty(tty: string) { return altScreenTtys.has(tty); }
