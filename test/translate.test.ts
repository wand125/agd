import { describe, test, expect } from "bun:test";
process.env.AGD_TRANSLATE_URL = "http://127.0.0.1:1/v1/";
const { splitFences, systemPrompt, translate, translateEnabled, handleTranslate, translateClientConfig } = await import("../web/translate");

describe("splitFences", () => {
  test("コードブロックを訳す対象から外す", () => {
    expect(splitFences("Hello\n```sh\nls -la\n```\nBye")).toEqual([
      { code: false, text: "Hello" },
      { code: true, text: "```sh\nls -la\n```" },
      { code: false, text: "Bye" },
    ]);
  });
  test("閉じていないコードブロックはコードのまま", () => {
    expect(splitFences("a\n```\nb")).toEqual([{ code: false, text: "a" }, { code: true, text: "```\nb" }]);
  });
});

describe("systemPrompt", () => {
  test("PLaMo には専用の設定行を渡す", () => {
    expect(systemPrompt("hf.co/pfnet/plamo-3-translate-8b-GGUF:Q4_K_M", "ja")).toBe("[plamo-translate]\ntarget_lang=ja");
  });
  test("それ以外のモデルには普通の指示", () => {
    expect(systemPrompt("gemma4:12b", "ja")).toContain("Output only the translation");
  });
});

describe("translate", () => {
  test("有効判定と URL の末尾スラッシュ除去、コードは送らない、結果はキャッシュ", async () => {
    expect(translateEnabled()).toBe(true);
    const calls: { url: string; body: any }[] = [];
    const fake = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url, body });
      return Response.json({ choices: [{ message: { content: ` 訳:${body.messages[1].content} ` } }] });
    };
    const src = "Hello\n\n```\ncode\n```\nBye";
    const out = await translate(src, fake as any);
    expect(out).toBe("訳:Hello\n\n```\ncode\n```\n訳:Bye");
    expect(calls.map(c => c.url)).toEqual(["http://127.0.0.1:1/v1/chat/completions", "http://127.0.0.1:1/v1/chat/completions"]);
    expect(calls[0].body.temperature).toBe(0);
    await translate(src, fake as any);
    expect(calls.length).toBe(2);
  });
  test("サーバーのエラーは例外にする", async () => {
    const fake = async () => new Response("boom", { status: 500 });
    await expect(translate("Something else", fake as any)).rejects.toThrow("500");
  });
});

describe("handleTranslate", () => {
  const req = (body: unknown) => new Request("http://x/api/translate", { method: "POST", body: JSON.stringify(body) });
  const ok = async (_u: string, init?: RequestInit) =>
    Response.json({ choices: [{ message: { content: "訳" + JSON.parse(String(init?.body)).messages[1].content } }] });
  test("画面に渡す設定", () => { expect(translateClientConfig()).toEqual({ target: "ja", model: "hf.co/pfnet/plamo-3-translate-8b-GGUF:Q4_K_M", auto: true, autoMinWords: 15 }); });
  test("空文字・長すぎる文は弾く", async () => {
    expect((await handleTranslate(req({ text: " " }), ok as any)).status).toBe(400);
    expect((await handleTranslate(req({ text: "a".repeat(30_001) }), ok as any)).status).toBe(413);
  });
  test("訳文を返す / サーバーの失敗は 502", async () => {
    expect(await (await handleTranslate(req({ text: "Hi there" }), ok as any)).json()).toEqual({ text: "訳Hi there" });
    const bad = async () => new Response("x", { status: 500 });
    expect((await handleTranslate(req({ text: "Other text" }), bad as any)).status).toBe(502);
  });
});
