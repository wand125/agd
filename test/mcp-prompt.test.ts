import { expect, test } from "bun:test";
import { promptAnswerKeys } from "../web/mcp/prompt-answer";
import type { PromptInfo } from "../web/screen";

const options = [{ key: "1", label: "Yes" }, { key: "2", label: "Always allow" }, { key: "3", label: "No" }];
const prompt = (agent: "claude" | "codex", kind: PromptInfo["kind"], cursorIndex = 0) => ({ agent, status: "waiting", prompt: { kind, cursorIndex, options } });
test("Claude numbered prompts send only the number, including label selection", () => {
  expect(promptAnswerKeys(prompt("claude", "numbered"), 2)).toEqual(["2"]);
  expect(promptAnswerKeys(prompt("claude", "numbered"), "No")).toEqual(["3"]);
});
test("Codex numbered and cursor prompts move relative to current cursor, then Enter", () => {
  expect(promptAnswerKeys(prompt("codex", "numbered"), "2")).toEqual(["Down", "Enter"]);
  expect(promptAnswerKeys(prompt("codex", "cursor", 2), "Yes")).toEqual(["Up", "Up", "Enter"]);
  expect(promptAnswerKeys(prompt("codex", "cursor", 1), 2)).toEqual(["Enter"]);
  expect(promptAnswerKeys(prompt("claude", "cursor"), 3)).toEqual(["Down", "Down", "Enter"]);
});
test("form rows use Right for selectors, Space for checkboxes, Enter for submit", () => {
  const s = { agent: "claude" as const, status: "waiting", prompt: { kind: "form" as const, options: [
    { key: "1", label: "Mode ◀ auto ▶" }, { key: "2", label: "[x] Enable" }, { key: "3", label: "Continue" },
  ] } };
  expect(promptAnswerKeys(s, 1)).toEqual(["Right"]);
  expect(promptAnswerKeys(s, 2)).toEqual(["Down", "Space"]);
  expect(promptAnswerKeys(s, 3)).toEqual(["Down", "Down", "Enter"]);
});
test("invalid choices, ambiguous labels and non-waiting prompts are rejected", () => {
  for (const choice of [0, 4, 1.5, "unknown", "2garbage"]) expect(() => promptAnswerKeys(prompt("claude", "numbered"), choice)).toThrow();
  expect(() => promptAnswerKeys({ ...prompt("codex", "cursor"), status: "idle" }, 1)).toThrow();
  expect(() => promptAnswerKeys({ agent: "codex", status: "waiting", prompt: { options: [options[0], options[0]] } }, "Yes")).toThrow();
});
