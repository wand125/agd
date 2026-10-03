import { describe, test, expect } from "bun:test";
import { parseTmuxPanes } from "../web/screen";
import { lastAssistantReply } from "../web/transcript";
import { replyHeadVisible } from "../web/reply";

describe("代替画面の検出", () => {
  test("alternate_on=1 のペインに alt が付く", () => {
    expect(parseTmuxPanes("/dev/ttys1|%1|work:0.0|1\n/dev/ttys2|%2|work:1.0|0")).toEqual([
      { tty: "ttys1", paneId: "%1", target: "work:0.0", alt: true },
      { tty: "ttys2", paneId: "%2", target: "work:1.0" },
    ]);
  });
});

describe("lastAssistantReply", () => {
  test("末尾に連続する assistant テキストを連結する(思考は飛ばす)", () => {
    expect(lastAssistantReply([
      { role: "user", text: "質問" },
      { role: "assistant", text: "途中" },
      { role: "tool_use", text: "{}" },
      { role: "tool_result", text: "ok" },
      { role: "thinking", text: "考え中" },
      { role: "assistant", text: "前半" },
      { role: "assistant", text: "後半" },
    ])).toBe("前半\n\n後半");
  });
  test("最後がツール呼び出しなら応答なし", () => {
    expect(lastAssistantReply([{ role: "assistant", text: "a" }, { role: "tool_use", text: "{}" }])).toBeUndefined();
  });
});

describe("replyHeadVisible", () => {
  const reply = "**原因が分かりました。** 設定が `fullscreen` です。\n\n- 1行目\n- 2行目";
  test("TUI が装飾した先頭行が画面にあれば見えている扱い", () => {
    const screen = "\x1b[1m●\x1b[0m \x1b[1m原因が分かりました。\x1b[0m 設定が fullscreen です。\n  - 1行目";
    expect(replyHeadVisible(reply, screen)).toBe(true);
  });
  test("先頭が画面外なら見えていない扱い", () => {
    expect(replyHeadVisible(reply, "  - 2行目\n> ")).toBe(false);
  });
});
