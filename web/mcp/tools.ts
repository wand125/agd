import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HOME, READONLY, codexHomeByLabel, claudeConfigDirByLabel } from "../config";
import { getSnapshot, remoteOf, remoteCacheFor, remoteHostOf } from "../poll";
import { rolloutById, transcriptPathFor } from "../detect";
import { findClaudeTranscript } from "../logs";
import { readTranscript, type LogEntry } from "../transcript";
import { LAUNCH_PROFILES, launchProfile } from "../launch-profiles";
import { captureScreens, openNew, sendToTty, sendKeyToTty, sendKeysToTty } from "../terminal";
import { remoteCapture, remoteKey, remoteSend, syncRemoteTranscript } from "../remote";
import { detectPrompt } from "../screen";
import type { Session, Snapshot } from "../types";
import type { Audit } from "./audit";
import { promptAnswerKeys } from "./prompt-answer";
import { RateLimit } from "./rate-limit";

type Agent = Session["agent"];
export type ToolDependencies = {
  snapshot: () => Snapshot;
  transcript: (session: Session) => Promise<LogEntry[]>;
  capture: (session: Session) => Promise<string | undefined>;
  send: (session: Session, text: string) => Promise<string>;
  keys: (session: Session, keys: string[]) => Promise<string>;
  start: (agent: Agent, cwd: string, account: string, launch?: { bin: string; args: string[] }) => Promise<string>;
  profile: (name: string, cwd: string, account: string) => Promise<{ name: string; agent: Agent; bin: string; args: string[]; disabled: string[] }>;
  cwd: (cwd: string) => string;
  account: (agent: Agent, label?: string) => string;
  now: () => number;
};

function remoteFor(s: Session) {
  const remote = remoteOf(s.key);
  const cached = s.remote && remoteCacheFor(s.remote.host);
  if (!remote || !cached || Date.now() - cached.at > 15_000) throw new Error("Remote session is unavailable or stale");
  return remote;
}

export function allowedCwd(cwd: string, home = HOME): string {
  const expanded = cwd.replace(/^~(?=\/|$)/, home);
  if (!isAbsolute(expanded)) throw new Error("cwd must be an existing directory under HOME");
  let path: string, root: string;
  try {
    path = realpathSync(resolve(expanded));
    root = realpathSync(home);
    if (!statSync(path).isDirectory()) throw new Error();
  } catch { throw new Error("cwd must be an existing directory under HOME"); }
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("cwd must be an existing directory under HOME");
  return path;
}

export const defaultDependencies: ToolDependencies = {
  snapshot: getSnapshot,
  async transcript(s) {
    const h = s.remote && remoteHostOf(s.remote.host);
    if (s.remote && !h) throw new Error("Remote host is unavailable");
    // リモートの agy は会話を取り寄せない(SQLite のため)
    const path = h ? (s.agent === "agy" ? null : await syncRemoteTranscript(h, s.agent, s.sid))
      : transcriptPathFor(s.agent, s.sid);
    return path ? readTranscript(path, s.agent) : [];
  },
  async capture(s) {
    if (s.remote) { const r = remoteFor(s); return remoteCapture(r.h, r.paneId); }
    return (await captureScreens([s.tty])).get(s.tty);
  },
  async send(s, text) {
    if (s.remote) { const r = remoteFor(s); return remoteSend(r.h, r.paneId, text); }
    return sendToTty(s.tty, text);
  },
  async keys(s, keys) {
    if (s.remote) {
      const r = remoteFor(s);
      let result = "";
      for (const key of keys) {
        result = await remoteKey(r.h, r.paneId, key);
        if (!result.startsWith("ok")) break;
        await Bun.sleep(120);
      }
      return result;
    }
    return keys.length === 1 ? sendKeyToTty(s.tty, keys[0]) : sendKeysToTty(s.tty, keys);
  },
  start: openNew,
  async profile(name, cwd, account) {
    const lp = launchProfile(name);
    if (!lp) throw new Error("Unknown profile");
    return { name: lp.name, agent: lp.agent, ...(await lp.prepare(cwd, account)) };
  },
  cwd: allowedCwd,
  account(agent, label) {
    if (agent === "agy") {
      if (label !== undefined) throw new Error("agy has no account labels");
      return "";
    }
    const account = (agent === "codex" ? codexHomeByLabel : claudeConfigDirByLabel)(label);
    if (label !== undefined && account.label !== label) throw new Error("Unknown account label");
    return account.label;
  },
  now: Date.now,
};

const id = { type: "string", minLength: 1, description: "Session id returned by list_sessions" };
const schema = (properties: Record<string, object>, required: string[] = []): Tool["inputSchema"] => ({ type: "object", properties, required, additionalProperties: false });
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const definitions: Tool[] = [
  { name: "list_sessions", description: "List Claude, Codex and Antigravity (agy) sessions. Use the returned id for other tools.", inputSchema: schema({}), annotations: read },
  { name: "get_session", description: "Read a session and recent conversation. Bodies are limited to 4000 characters; tool calls/results are one-line summaries.", inputSchema: schema({ id, max_entries: { type: "integer", minimum: 1, maximum: 100, default: 20 } }, ["id"]), annotations: read },
  { name: "get_last_reply", description: "Read the latest assistant reply, up to 20000 characters.", inputSchema: schema({ id }, ["id"]), annotations: read },
  { name: "send_message", description: "Send text followed by Enter. Waiting prompts must be answered with answer_prompt.", inputSchema: schema({ id, text: { type: "string", minLength: 1, maxLength: 8000 } }, ["id", "text"]), annotations: write },
  { name: "answer_prompt", description: "Answer a waiting prompt with a 1-based option number or an exact option label. May approve terminal actions.", inputSchema: schema({ id, choice: { anyOf: [{ type: "integer", minimum: 1 }, { type: "string", minLength: 1 }] } }, ["id", "choice"]), annotations: write },
  { name: "interrupt", description: "Send Escape to a running session.", inputSchema: schema({ id }, ["id"]), annotations: { ...write, idempotentHint: true } },
  { name: "start_session", description: "Start a local session in an existing directory under HOME; no directories are created. The new session appears on the next poll.", inputSchema: schema({ agent: { type: "string", enum: ["claude", "codex", "agy"], default: "claude" }, cwd: { type: "string", minLength: 1 }, account: { type: "string", minLength: 1 }, profile: { type: "string", enum: Object.keys(LAUNCH_PROFILES), description: "Optional launch preset. codex-nomcp: Codex with every MCP server, plugins, ChatGPT apps and built-in web search disabled (verified with `codex mcp list` before launch; refuses to start otherwise)" } }, ["cwd"]), annotations: write },
];
const writing = new Set(["send_message", "answer_prompt", "interrupt", "start_session"]);

export class McpTools {
  private limiter: RateLimit;
  private queue: Promise<unknown> = Promise.resolve();
  private deps: ToolDependencies;
  readonly writeEnabled: boolean;
  constructor(writeEnabled: boolean, private audit: Audit, dependencies: Partial<ToolDependencies> = {}) {
    this.writeEnabled = writeEnabled && !READONLY;
    this.deps = { ...defaultDependencies, ...dependencies };
    this.limiter = new RateLimit(10, 60_000, this.deps.now);
  }

  list(canWrite = true): Tool[] { return definitions.filter(d => !writing.has(d.name) || (this.writeEnabled && canWrite)); }

  private session(id: string, operating = false): Session {
    const snapshot = this.deps.snapshot();
    const s = snapshot.sessions.find(s => s.key === id);
    if (!s) throw new Error("Unknown session id");
    if (operating && (!s.running || (!s.tty && !s.remote) || this.deps.now() - snapshot.at > 15_000))
      throw new Error("Session is not running, operable or recently observed");
    return s;
  }

  private info(s: Session) {
    return { id: s.key, name: s.name, agent: s.agent, account: s.account ?? this.deps.account(s.agent), host: s.remote?.host ?? "local", cwd: s.cwd,
      status: !s.running ? "done" : s.status === "waiting" ? "waiting" : s.status === "busy" ? "running" : "idle",
      ...(s.status === "waiting" && s.prompt ? { waiting_prompt: { kind: s.prompt.kind ?? "cursor", question: s.prompt.question ?? "", options: s.prompt.options.map((o, i) => ({ choice: i + 1, label: o.label, ...(o.description ? { description: o.description } : {}) })) } } : {}),
      last_activity: new Date(this.deps.snapshot().at - Math.max(0, s.ageS) * 1000).toISOString() };
  }

  async call(name: string, args: Record<string, unknown>, client: string, canWrite = true): Promise<unknown> {
    const event = { client, tool: name, session: typeof args.id === "string" ? args.id : undefined,
      text: name === "send_message" && typeof args.text === "string" ? args.text.slice(0, 200) : undefined };
    this.audit({ ...event, event: "tool_start" });
    try {
      const definition = this.list(canWrite).find(t => t.name === name);
      if (!definition) throw new Error("Unknown or disabled tool");
      if (Object.keys(args).some(k => !Object.hasOwn(definition.inputSchema.properties!, k))) throw new Error("Unknown argument");
      for (const key of definition.inputSchema.required ?? []) if (!(key in args)) throw new Error(`Missing ${key}`);
      if (name !== "list_sessions" && name !== "start_session" && (typeof args.id !== "string" || !args.id)) throw new Error("id is required");
      let result: unknown;
      if (writing.has(name)) {
        if (!this.limiter.take()) throw new Error("Write rate limit exceeded: 10 operations per minute");
        // Serialize writes so two answers cannot act on the same old cursor state.
        const pending = this.queue.then(() => this.mutate(name, args, event));
        this.queue = pending.catch(() => {});
        result = await pending;
      } else if (name === "list_sessions") {
        result = this.deps.snapshot().sessions.map(s => this.info(s));
      } else {
        const s = this.session(args.id as string);
        const entries = await this.deps.transcript(s);
        if (name === "get_session") {
          const max = args.max_entries ?? 20;
          if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 100) throw new Error("max_entries must be an integer from 1 to 100");
          const conversation = entries.filter(e => ["user", "assistant", "tool_use", "tool_result"].includes(e.role)).slice(-max).map(e => ({ role: e.role,
            text: e.role.startsWith("tool_") ? `${e.title ?? e.role}: ${e.text.replace(/\s+/g, " ")}`.slice(0, 300) : e.text.slice(0, 4000),
            ...(e.ts ? { ts: e.ts } : {}) }));
          result = { ...this.info(s), entries: conversation };
        } else {
          const last = entries.findLastIndex(e => e.role === "assistant");
          const parts: string[] = [];
          for (let i = last; i >= 0; i--) {
            const e = entries[i];
            if (e.role === "thinking") continue;
            if (e.role !== "assistant") break;
            parts.unshift(e.text);
          }
          const text = parts.join("\n\n");
          result = { id: s.key, text: text.slice(0, 20000), truncated: text.length > 20000 };
        }
      }
      this.audit({ ...event, event: "tool_end", result: "ok" });
      return result;
    } catch (error) {
      this.audit({ ...event, event: "tool_end", result: "error" });
      throw error;
    }
  }

  private async mutate(name: string, args: Record<string, unknown>, event: { client: string; tool: string; session?: string; text?: string }) {
    if (name === "start_session") {
      const agent = args.agent ?? "claude";
      if (agent !== "claude" && agent !== "codex" && agent !== "agy") throw new Error("agent must be claude, codex or agy");
      if (typeof args.cwd !== "string" || !args.cwd) throw new Error("cwd is required");
      if (args.account !== undefined && (typeof args.account !== "string" || !args.account)) throw new Error("Invalid account label");
      const cwd = this.deps.cwd(args.cwd);
      const account = this.deps.account(agent, args.account as string | undefined);
      if (args.profile !== undefined && typeof args.profile !== "string") throw new Error("Invalid profile");
      const profile = args.profile ? await this.deps.profile(args.profile as string, cwd, account) : undefined;
      if (profile && profile.agent !== agent) throw new Error(`Profile ${profile.name} is for ${profile.agent}`);
      this.audit({ ...event, event: "write_before", before: { agent, cwd, account, profile: profile?.name, disabledMcp: profile?.disabled } });
      const result = await this.deps.start(agent, cwd, account, profile && { bin: profile.bin, args: profile.args });
      this.audit({ ...event, event: "write_after", result: result.startsWith("ok") ? "ok" : "error" });
      if (!result.startsWith("ok")) throw new Error("Terminal launch failed");
      return profile ? { ok: true, agent, cwd, account, profile: profile.name, disabledMcp: profile.disabled } : { ok: true, agent, cwd, account };
    }
    const s = this.session(args.id as string, true);
    const before = await this.deps.capture(s);
    const livePrompt = detectPrompt(before);
    const current = this.session(s.key, true);
    if (s.tty !== current.tty || s.pid !== current.pid || JSON.stringify(s.remote) !== JSON.stringify(current.remote)) throw new Error("Session changed before input");
    const state = { ...s, ...(livePrompt ? { status: "waiting", prompt: livePrompt } : {}) };
    let keys: string[] | undefined;
    if (name === "send_message") {
      if (s.status === "waiting" || livePrompt) throw new Error("Session is waiting; use answer_prompt");
      if (typeof args.text !== "string" || !args.text.trim() || args.text.length > 8000) throw new Error("text must contain 1 to 8000 characters");
    } else if (name === "answer_prompt") {
      if (typeof args.choice !== "string" && typeof args.choice !== "number") throw new Error("choice must be an option number or label");
      // A fresh capture must still show a prompt. Prefer its cursor over cached data.
      if (!livePrompt) throw new Error("Waiting prompt could not be verified on the current screen");
      keys = promptAnswerKeys(state, args.choice);
    } else keys = ["Escape"];
    this.audit({ ...event, event: "write_before", before: { status: state.status, prompt: state.prompt, keys, screen: before?.slice(-4000) } });
    let ok = false;
    try {
      const result = keys ? await this.deps.keys(current, keys) : await this.deps.send(current, args.text as string);
      ok = result.startsWith("ok");
      if (!ok) throw new Error("Terminal input failed");
    } finally {
      let after: string | undefined;
      try { after = await this.deps.capture(current); } catch { /* Record an unavailable screen too. */ }
      this.audit({ ...event, event: "write_after", result: ok ? "ok" : "error", after: { screen: after?.slice(-4000), prompt: detectPrompt(after) } });
    }
    return { ok: true };
  }
}
