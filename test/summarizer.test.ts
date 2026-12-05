import { describe, test, expect } from "bun:test";
process.env.AGD_SUMMARY_URL = "http://127.0.0.1:1/v1/";
process.env.AGD_SUMMARY_MODEL = "test-model";
delete process.env.AGD_SUMMARY_BACKEND;
const { resolveBackend, summaryBackends, cleanSummary, runSummary } = await import("../web/summarizer");

describe("summarizer", () => {
  test("ローカルを設定すると選択肢に出る", () => {
    expect(summaryBackends()).toContain("local");
    expect(summaryBackends()[0]).toBe("claude");
  });
  test("保存値の解決(未設定は claude、不明値も claude)", () => {
    expect(resolveBackend(undefined)).toBe("claude");
    expect(resolveBackend("local")).toBe("local");
    expect(resolveBackend("bogus")).toBe("claude");
  });
  test("<think> を取り除く", () => {
    expect(cleanSummary("<think>\nうーん\n</think>\n\n要約です")).toBe("要約です");
  });
  test("ローカルは OpenAI 互換 API を呼ぶ / 失敗は空文字", async () => {
    let url = "", body: any;
    const ok = async (u: string, init?: RequestInit) => {
      url = u; body = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: " 作業中: テスト追加 " } }] });
    };
    expect(await runSummary("local", "prompt", ok as any)).toBe("作業中: テスト追加");
    expect(url).toBe("http://127.0.0.1:1/v1/chat/completions");
    expect(body.model).toBe("test-model");
    expect(body.reasoning_effort).toBe("none");
    const bad = async () => new Response("x", { status: 500 });
    expect(await runSummary("local", "prompt", bad as any)).toBe("");
  });
});

