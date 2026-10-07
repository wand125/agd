// 外部コマンドと AppleScript の実行を共通化する。
// タイムアウト・終了待ち・エラー文字列の扱いを保持し、呼び出し時だけ実行する。
// ---------------------------------------------------------------- 共通ユーティリティ
import { OSASCRIPT_TIMEOUT_MS } from "./config";

export async function runCommand(cmd: string[], input?: string, timeoutMs?: number, env?: Record<string, string>) {
  const p = Bun.spawn(cmd, {
    stdin: input ? new TextEncoder().encode(input) : undefined,
    stderr: "pipe",
    env,
  });
  const outPromise = new Response(p.stdout).text();
  const errPromise = new Response(p.stderr).text();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = timeoutMs === undefined ? false : await Promise.race([
    p.exited.then(() => false),
    new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut) {
    // Apple Events が詰まっても子プロセスを残さない。通常終了を少し待ち、だめなら強制終了する
    try { p.kill("SIGTERM"); } catch {}
    const exited = await Promise.race([
      p.exited.then(() => true),
      Bun.sleep(250).then(() => false),
    ]);
    if (!exited) {
      try { p.kill("SIGKILL"); } catch {}
    }
  }
  await p.exited;
  const [out, err] = await Promise.all([outPromise, errPromise]);
  return { out, err, timedOut };
}

export async function sh(cmd: string[], input?: string, timeoutMs?: number, env?: Record<string, string>): Promise<string> {
  try {
    const r = await runCommand(cmd, input, timeoutMs, env);
    return r.timedOut ? "" : r.out;
  } catch {
    return "";
  }
}

export async function osascriptResult(script: string, args: string[] = [], timeoutMs = OSASCRIPT_TIMEOUT_MS) {
  try {
    const r = await runCommand(["osascript", "-e", script, ...args], undefined, timeoutMs);
    const timedOut = r.timedOut || /AppleEvent timed out|-1712/i.test(r.err);
    return { out: timedOut ? "" : r.out, timedOut };
  } catch {
    return { out: "", timedOut: false };
  }
}

export async function osascript(script: string, args: string[] = [], timeoutMs = OSASCRIPT_TIMEOUT_MS): Promise<string> {
  return (await osascriptResult(script, args, timeoutMs)).out;
}

// stderr も見て AppleScript エラーを表面化させる版
export async function shStrict(cmd: string[], input?: string, timeoutMs?: number): Promise<string> {
  try {
    const r = await runCommand(cmd, input, timeoutMs);
    if (r.timedOut || /AppleEvent timed out|-1712/i.test(r.err)) return "error: timeout";
    if (r.out.trim()) return r.out.trim();
    if (r.err.trim()) return "error: " + r.err.trim().split("\n")[0].slice(0, 200);
    return "ok";
  } catch (e: any) {
    return "error: " + (e?.message ?? String(e));
  }
}
