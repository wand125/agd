// カードの英語の内容をローカルの LLM で日本語に訳す。
//
// OpenAI 互換の /chat/completions を持つサーバー(Ollama・llama.cpp・LM Studio など)を
// AGD_TRANSLATE_URL で指定したときだけ有効になる。未指定ならボタンも出さない。
// 本文は外部の翻訳サービスには送らない(指定したサーバーにだけ送る)。
//
// 本体とのつなぎ目は末尾の translateClientConfig / handleTranslate だけ。画面側は
// web/public/translate.js にまとまっていて、有効なときだけ読み込まれる。

// 環境変数は呼ぶたびに読む(読み込み順に左右されないように)
const base = () => (process.env.AGD_TRANSLATE_URL ?? "").trim().replace(/\/+$/, "");
export const TRANSLATE_MODEL = (process.env.AGD_TRANSLATE_MODEL ?? "").trim()
  || "hf.co/pfnet/plamo-3-translate-8b-GGUF:Q4_K_M";
export const TRANSLATE_TARGET = (process.env.AGD_TRANSLATE_TARGET ?? "").trim() || "ja";
const TIMEOUT_MS = Number(process.env.AGD_TRANSLATE_TIMEOUT_MS || 120_000);

// カードの応答の上限(REPLY_CAP)と揃える。これより長いものは受け付けない
export const TRANSLATE_MAX_CHARS = 30_000;

export const translateEnabled = () => base() !== "";

// PLaMo Translate は system メッセージの先頭行 [plamo-translate] で設定を受け取る。
// それ以外のモデルには、訳文だけを返すよう普通に指示する
export function systemPrompt(model: string, target: string): string {
  if (/plamo/i.test(model)) return `[plamo-translate]\ntarget_lang=${target}`;
  return `Translate the user's text into the language with code "${target}". ` +
    "Keep Markdown, line breaks, file paths, commands and identifiers as they are. " +
    "Output only the translation.";
}

// コードブロック(``` で囲んだ部分)は訳さずにそのまま残す。訳すと壊れるため
export function splitFences(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = [];
  const lines = text.split("\n");
  let buf: string[] = [];
  let inCode = false;
  const flush = (code: boolean) => {
    if (buf.length) out.push({ code, text: buf.join("\n") });
    buf = [];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inCode) { flush(false); buf.push(line); inCode = true; }
      else { buf.push(line); flush(true); inCode = false; }
      continue;
    }
    buf.push(line);
  }
  flush(inCode);  // 閉じていないコードブロックはコードのまま残す
  return out;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function translateOne(text: string, fetchFn: Fetch): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetchFn(`${base()}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: TRANSLATE_MODEL,
        temperature: 0,
        stream: false,
        messages: [
          { role: "system", content: systemPrompt(TRANSLATE_MODEL, TRANSLATE_TARGET) },
          { role: "user", content: text },
        ],
      }),
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`translate server ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const out = j?.choices?.[0]?.message?.content;
    if (typeof out !== "string") throw new Error("translate server returned no text");
    return out.trim();
  } finally { clearTimeout(timer); }
}

// 同じ内容を何度も訳さない。カードは 2.5 秒ごとに描き直され、切り替えのたびに呼ばれうる
const cache = new Map<string, string>();
const CACHE_MAX = 500;
const inflight = new Map<string, Promise<string>>();

export async function translate(text: string, fetchFn: Fetch = fetch): Promise<string> {
  const hit = cache.get(text);
  if (hit !== undefined) {
    cache.delete(text); cache.set(text, hit);  // 最近使ったものを末尾へ
    return hit;
  }
  let p = inflight.get(text);
  if (!p) {
    p = (async () => {
      const parts = splitFences(text);
      const out: string[] = [];
      // ローカルの GPU 1 枚を想定して、1 つずつ順に送る
      for (const part of parts) {
        if (part.code || !part.text.trim()) out.push(part.text);
        else {
          // 前後の空行は訳文の整形で消えるので、元のまま付け直す
          const lead = part.text.match(/^\s*/)![0], trail = part.text.match(/\s*$/)![0];
          out.push(lead + await translateOne(part.text.trim(), fetchFn) + trail);
        }
      }
      return out.join("\n");
    })();
    inflight.set(text, p);
  }
  try {
    const result = await p;
    cache.set(text, result);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return result;
  } finally { inflight.delete(text); }
}

// ---- HTTP とのつなぎ目(api.ts からはこの 2 つだけを呼ぶ) ----

// /api/config に載せる値。無効なら null で、画面は translate.js を読み込まない
// auto: 英語の長文を画面側で先に訳しておくか(AGD_TRANSLATE_AUTO=0 で止める)
export const translateClientConfig = () => translateEnabled() ? {
  target: TRANSLATE_TARGET, model: TRANSLATE_MODEL,
  auto: process.env.AGD_TRANSLATE_AUTO !== "0",
  // 先読みする英単語数の下限(割合ではなく数で判定する)
  autoMinWords: Number(process.env.AGD_TRANSLATE_AUTO_MIN_WORDS || 15),
} : null;

// POST /api/translate {text} -> {text}
export async function handleTranslate(req: Request, fetchFn: Fetch = fetch): Promise<Response> {
  if (!translateEnabled()) return Response.json({ error: "translation disabled" }, { status: 404 });
  const { text } = await req.json().catch(() => ({})) as { text?: unknown };
  if (typeof text !== "string" || !text.trim()) return Response.json({ error: "text required" }, { status: 400 });
  if (text.length > TRANSLATE_MAX_CHARS) return Response.json({ error: "text too long" }, { status: 413 });
  try {
    return Response.json({ text: await translate(text, fetchFn) });
  } catch (e: any) {
    return Response.json({ error: String(e?.name === "AbortError" ? "timeout" : e?.message ?? e) }, { status: 502 });
  }
}
