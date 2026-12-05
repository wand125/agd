import { describe, test, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// agy の会話 DB(conversation_summaries.db)を一時フォルダに作って読ませる
const home = mkdtempSync(join(tmpdir(), "agd-agy-"));
process.env.AGD_AGY_HOME = home;
const agy = await import("../web/agy");
const { agyProcesses } = await import("../web/detect");

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  const db = new Database(join(home, "conversation_summaries.db"));
  db.run(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text, step_count integer,
    last_modified_time text, workspace_uris text, status text, not_fully_idle numeric, killed numeric,
    last_user_input_time text, app_data_dir text, nesting_depth integer)`);
  db.run(`CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED,
    user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED, user_body, agent_body)`);
  const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run("c-new", "Fix the build", "", 8, "2026-12-02 05:52:33.463975+00:00", `["file:///work/proj%20a"]`,
    "CASCADE_RUN_STATUS_RUNNING", 0, 0, "2026-12-02 05:52:16.298403+00:00", "antigravity-cli", 0);
  ins.run("c-old", "", "Old chat", 3, "2026-12-01 01:00:00+00:00", `["file:///work/b"]`,
    "CASCADE_RUN_STATUS_IDLE", 0, 0, "0001-01-01 00:00:00+00:00", "antigravity-cli", 0);
  // Antigravity アプリ側の会話は対象外
  ins.run("c-app", "App", "", 1, "2026-12-02 06:00:00+00:00", `["file:///work/a"]`, "", 0, 0, "", "antigravity", 0);
  const fts = db.prepare(`INSERT INTO conversations_fts VALUES (?,?,?,?,?,?)`);
  fts.run("c-new", -1, "", "", "", "");
  // 本文は手順を "\n" でつないだもの。手順 1 と 4 は道具だけ(空)。日本語でバイト位置がずれないか確かめる
  const agentBody = "\n\n日本語の答え\nsecond line";
  fts.run("c-new", 0, new TextEncoder().encode("[[0,0]]"), new TextEncoder().encode("[[1,0],[4,1],[7,2]]"), "直して", agentBody);
  db.close();
});

describe("agy の会話", () => {
  test("CLI の会話だけを新しい順に読む。作業フォルダ・状態・題名", () => {
    const list = agy.agyConversations();
    expect(list.map(c => c.id)).toEqual(["c-new", "c-old"]);
    expect(list[0]).toMatchObject({ cwd: "/work/proj a", busy: true, title: "Fix the build", steps: 8 });
    expect(list[1]).toMatchObject({ title: "Old chat", busy: false, lastInput: 0 });
  });
  test("手順ごとに発言を組み立てる(空の手順は捨てる)", () => {
    expect(agy.readAgyTranscript("c-new")).toEqual([
      { role: "user", text: "直して" },
      { role: "assistant", text: "日本語の答え\nsecond line" },
    ]);
  });
  test("作業フォルダと起動時刻で会話を探す", () => {
    const started = Date.parse("2026-12-02T05:50:00Z") / 1000;
    expect(agy.agyByCwd("/work/proj a", started)?.id).toBe("c-new");
    expect(agy.agyByCwd("/work/proj a", started, new Set(["c-new"]))).toBeUndefined();
    expect(agy.agyByCwd("/work/proj a", started + 3600)).toBeUndefined();
  });
  test("仮想パスの往復", () => {
    expect(agy.agyIdFromPath(agy.agyVirtualPath("c-new"))).toBe("c-new");
  });
});

describe("agy のプロセス", () => {
  test("対話プロセスだけを拾い、--conversation を読む", () => {
    expect(agy.parseAgyProcess(["/Users/x/.local/bin/agy"])).toEqual({});
    expect(agy.parseAgyProcess(["agy", "--conversation", "abc"])).toEqual({ conversation: "abc" });
    expect(agy.parseAgyProcess(["agy", "-r", "abc"])).toEqual({ conversation: "abc" });
    expect(agy.parseAgyProcess(["agy", "-p", "hi"])).toBeNull();
    expect(agy.parseAgyProcess(["agy", "mcp", "list"])).toBeNull();
    expect(agy.parseAgyProcess(["/usr/bin/agyx"])).toBeNull();
  });
  test("ps の出力から tty のあるものだけ", () => {
    const ps = [
      "42550 01:02:03 ttys039 agy",
      "42551 00:10 ?? /Users/x/.local/bin/agy acp",
      "42552 00:05 ttys040 /Users/x/.local/bin/agy --conversation c-old",
      "42553 00:05 ttys041 node /x/claude",
    ].join("\n");
    expect(agyProcesses(ps)).toEqual([
      { pid: 42550, tty: "ttys039", age: 3723, conversation: "" },
      { pid: 42552, tty: "ttys040", age: 5, conversation: "c-old" },
    ]);
  });
});
