// セッション状態の変化に応じた要約要求と macOS 通知を扱う。
// 通知コマンドの探索・実行は呼び出し時に行い、起動処理は持たない。
import { sh, osascript } from "./proc";
import { PORT, getConfig } from "./config";
import { type StatusChange, type Session } from "./types";
import { requestSummary, hasSummary, baseKey } from "./index-client";

let notifierPath: string | null | undefined; // undefined=未チェック

async function macNotify(title: string, body: string, tty: string) {
  if (notifierPath === undefined)
    notifierPath = (await sh(["sh", "-c", "command -v terminal-notifier"])).trim() || null;
  if (notifierPath) {
    const args = [notifierPath, "-title", title, "-message", body, "-group", `agd-${tty || title}`];
    if (tty) args.push("-execute", `curl -s -X POST http://localhost:${PORT}/api/focus -H 'Content-Type: application/json' -d '{"tty":"${tty}"}'`);
    await sh(args);
  } else {
    await osascript(`display notification "${body.replace(/"/g, "'")}" with title "${title.replace(/"/g, "'")}"`);
  }
  console.log(`macos notify: ${title}`);
}

// 要約トリガー: busy → idle/waiting の遷移時 + 要約未作成の実行中セッション
export function fireSummaries(changes: StatusChange[], running: Session[]) {
  if (getConfig().summarize === false) return;
  for (const c of changes)
    if (c.from === "busy" && (c.to === "waiting" || c.to === "idle")) requestSummary(c.key);
  for (const s of running)
    if (!hasSummary(baseKey(s.key))) requestSummary(s.key, false, true);
}

// macOS 通知(busy→waiting/idle)
export function fireMacNotify(changes: StatusChange[]) {
  if (!getConfig().macNotify) return;
  for (const c of changes) {
    if (c.from !== "busy" || (c.to !== "waiting" && c.to !== "idle")) continue;
    const label = c.to === "waiting" ? "入力待ち" : "完了";
    macNotify(`${c.name} — ${label}`, `${c.agent} / クリックでターミナルへ`, c.tty).catch(() => {});
  }
}
