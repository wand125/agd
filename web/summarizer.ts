// 1 行要約に使う LLM の切り替え。
//
// - claude: `claude -p --model haiku`(既定。Claude Code にログインしていれば動く)
// - local : OpenAI 互換の /chat/completions(Ollama・llama.cpp・LM Studio など)。
//           AGD_SUMMARY_URL と AGD_SUMMARY_MODEL を両方指定したときだけ選べる
//
// どちらを使うかは設定画面(⚙)で切り替え、設定ファイルに保存する。
// Worker(search-worker.ts)からも読むので、ここではメインスレッドの状態に頼らない。

export type SummaryBackend = "claude" | "local";
export const SUMMARY_BACKENDS: readonly SummaryBackend[] = ["claude", "local"];


// 環境変数は呼ぶたびに読む(テストや起動後の差し替えで、読み込み順に左右されないように)
const localUrl = () => (process.env.AGD_SUMMARY_URL ?? "").trim().replace(/\/+$/, "");
const localModel = () => (process.env.AGD_SUMMARY_MODEL ?? "").trim();
const localTimeoutMs = () => Number(process.env.AGD_SUMMARY_TIMEOUT_MS || 120_000);
// 考える過程を出すモデル(Ollama の gemma4・qwen3 など)は、既定のままだと考える分で
// 出力枠を使い切り、本文が空で返る(実測)。"none" で止める。送らないなら空にする
const localReasoning = () => process.env.AGD_SUMMARY_REASONING ?? "none";

export const localSummaryAvailable = () => localUrl() !== "" && localModel() !== "";

// 画面に出す選択肢。ローカルは設定があるときだけ
export function summaryBackends(): SummaryBackend[] {
  return SUMMARY_BACKENDS.filter(b => b === "claude" || localSummaryAvailable());
}

// 保存された値が使えないもの(ローカルの設定を消した等)なら claude に戻す。
// 未設定なら AGD_SUMMARY_BACKEND、それも無ければ claude
export function resolveBackend(saved?: string): SummaryBackend {
  const want = saved || process.env.AGD_SUMMARY_BACKEND || "claude";
  return (summaryBackends() as string[]).includes(want) ? want as SummaryBackend : "claude";
}

// 考える過程を出すモデル(<think>…</think>)の分は捨てる
export function cleanSummary(out: string): string {
  return out.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function runLocal(prompt: string, fetchFn: Fetch): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), localTimeoutMs());
  try {
    const reasoning = localReasoning();
    const r = await fetchFn(`${localUrl()}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: localModel(), temperature: 0.2, max_tokens: 1000, stream: false,
        ...(reasoning ? { reasoning_effort: reasoning } : {}),
        messages: [{ role: "user", content: prompt }],
      }),
      signal: ac.signal,
    });
    if (!r.ok) return "";
    const j: any = await r.json();
    const out = j?.choices?.[0]?.message?.content;
    return typeof out === "string" ? out : "";
  } catch { return ""; }
  finally { clearTimeout(timer); }
}

let claudeAvailable: boolean | undefined;

async function shOut(cmd: string[], input?: string): Promise<string> {
  try {
    const p = Bun.spawn(cmd, { stdin: input ? new TextEncoder().encode(input) : undefined, stderr: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out;
  } catch { return ""; }
}

async function runClaude(prompt: string): Promise<string> {
  if (claudeAvailable === undefined)
    claudeAvailable = !!(await shOut(["sh", "-c", "command -v claude"])).trim();
  if (!claudeAvailable) return "";
  return shOut(["claude", "-p", "--model", "haiku", "--no-session-persistence"], prompt);
}

// 要約文を返す。失敗したら空文字
export async function runSummary(backend: SummaryBackend, prompt: string, fetchFn: Fetch = fetch): Promise<string> {
  const out = backend === "local" && localSummaryAvailable() ? await runLocal(prompt, fetchFn)
    : await runClaude(prompt);
  return cleanSummary(out);
}
