import type { Session } from "../types";

// TypeScript counterpart of core.js answerPrompt, shared by local and remote
// MCP operations. The browser can adopt this pure key planner separately.
export function promptAnswerKeys(s: Pick<Session, "agent" | "status" | "prompt">, choice: string | number): string[] {
  if (s.status !== "waiting" || !s.prompt) throw new Error("Session is not waiting for a prompt");
  const p = s.prompt;
  const matches = typeof choice === "string" ? p.options.flatMap((o, i) => o.label === choice ? [i + 1] : []) : [];
  const n = typeof choice === "number" ? choice
    : /^\d+$/.test(choice) ? Number(choice) : matches.length === 1 ? matches[0] : NaN;
  if (!Number.isInteger(n) || n < 1 || n > p.options.length) throw new Error("Choose a valid option number or an unambiguous exact label");
  if (p.kind === "numbered" && s.agent === "claude") return [String(n)];
  const cursor = p.cursorIndex ?? 0;
  if (!Number.isInteger(cursor) || cursor < 0 || cursor >= p.options.length) throw new Error("Invalid prompt cursor");
  const delta = n - 1 - cursor;
  const move: string[] = Array(Math.abs(delta)).fill(delta > 0 ? "Down" : "Up");
  const label = p.options[n - 1].label;
  const confirm = p.kind === "form" && /(◀|▶)/.test(label) ? "Right"
    : p.kind === "form" && /\[[ xX✔✓*]\]/.test(label) ? "Space" : "Enter";
  // sendKeysToTty has a 20-key cap. Reject instead of silently dropping Enter.
  if (move.length + 1 > 20) throw new Error("Prompt requires too many cursor movements");
  return [...move, confirm];
}
