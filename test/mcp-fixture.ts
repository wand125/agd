import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import { OAuth, pkceChallenge } from "../web/mcp/oauth";
import { McpTools, type ToolDependencies } from "../web/mcp/tools";
import type { Snapshot } from "../web/types";
import type { AuditEvent } from "../web/mcp/audit";

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
export function temporary() { const path = realpathSync(mkdtempSync(join(tmpdir(), "agd-mcp-"))); directories.push(path); return path; }
export const issuer = "https://mcp.example.com";
export const redirect = "https://client.example.com/callback";
export const verifier = "a".repeat(64);
export function oauthFixture(write = false) {
  let time = 1_800_000_000_000;
  const path = join(temporary(), "mcp-tokens.json");
  const options = { publicUrl: issuer, passphrase: "unit-test-secret", tokenPath: path, write, now: () => time };
  const oauth = new OAuth(options);
  const client = oauth.register({ redirect_uris: [redirect], client_name: "Test <client>", token_endpoint_auth_method: "none" }, "127.0.0.1");
  const params = () => new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code", code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier), resource: oauth.resource, state: "state with & and 日本語" });
  const code = (p = params()) => {
    const html = oauth.authorizationPage(p, "127.0.0.1");
    const ticket = html.match(/name="ticket" value="([^"]+)"/)![1];
    const location = new URL(oauth.authorize(new URLSearchParams({ ticket, passphrase: options.passphrase }), "127.0.0.1"));
    return { code: location.searchParams.get("code")!, location, ticket };
  };
  const tokenParams = (authorizationCode = code().code) => new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id,
    redirect_uri: redirect, code: authorizationCode, code_verifier: verifier, resource: oauth.resource });
  return { oauth, options, path, client, params, code, tokenParams, advance: (ms: number) => time += ms };
}

export function toolFixture(write = true, extra: Partial<ToolDependencies> = {}) {
  let now = 1_800_000_000_000;
  const events: AuditEvent[] = [];
  const sent: unknown[] = [];
  const snapshot: Snapshot = { at: now, multiAccount: true, accounts: ["main", "work"], codexMultiAccount: true, codexAccounts: ["main", "work"], sessions: [
    { key: "claude:local", sid: "local", agent: "claude", name: "Local", cwd: "/home/test/project", account: "work", status: "busy", running: true, tty: "ttys001", ageS: 10 },
    { key: "remote:codex:id", sid: "id", agent: "codex", name: "Remote", cwd: "/remote/project", account: "main", status: "idle", running: true, tty: "", ageS: 20,
      remote: { host: "wsl", paneId: "%1", target: "work:1.0" } },
    { key: "claude:done", sid: "done", agent: "claude", name: "Done", cwd: "/home/test/project", status: "resumable", running: false, tty: "", ageS: 30 },
  ] };
  const audit = (event: AuditEvent) => { events.push(event); };
  const tools = new McpTools(write, audit, { snapshot: () => snapshot, now: () => now,
    transcript: async () => [], capture: async () => "working",
    send: async (s, text) => { sent.push({ id: s.key, text }); return "ok(mock)"; },
    keys: async (s, keys) => { sent.push({ id: s.key, keys }); return "ok(mock)"; },
    start: async (agent, cwd, account, launch) => { sent.push(launch ? { agent, cwd, account, launch } : { agent, cwd, account }); return "ok(mock)"; },
    profile: async (name, _cwd, _account) => {
      if (name !== "codex-nomcp") throw new Error("Unknown profile");
      return { name, agent: "codex" as const, bin: "/bin/codex", args: ["--disable", "plugins"], disabled: ["searxng"] };
    },
    account: (_agent, label) => label ?? "main", cwd: cwd => cwd, ...extra });
  return { tools, snapshot, events, sent, audit, advance: (ms: number) => { now += ms; snapshot.at = now; } };
}
