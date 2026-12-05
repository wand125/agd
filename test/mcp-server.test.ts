import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpHandler, startMcpServer } from "../web/mcp/server";
import { createAudit } from "../web/mcp/audit";
import { issuer, oauthFixture, redirect, temporary, toolFixture, verifier } from "./mcp-fixture";

test("MCP without or with expired Bearer returns 401 with resource_metadata, including GET", async () => {
  const f = oauthFixture();
  const t = toolFixture(false);
  const handler = createMcpHandler({ oauth: f.oauth, tools: t.tools, audit: t.audit });
  for (const headers of [new Headers(), new Headers({ Authorization: "Bearer invalid" })]) {
    const response = await handler(new Request(issuer + "/mcp", { headers }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${issuer}/.well-known/oauth-protected-resource"`);
  }
  const token = f.oauth.token(f.tokenParams()).access_token;
  f.advance(3600_000);
  expect((await handler(new Request(issuer + "/mcp", { headers: { Authorization: `Bearer ${token}` } }))).status).toBe(401);
});

test("official SDK initializes, sends initialized notification, lists only read tools and calls them over Streamable HTTP", async () => {
  const f = oauthFixture();
  const t = toolFixture(false);
  const token = f.oauth.token(f.tokenParams()).access_token;
  const handler = createMcpHandler({ oauth: f.oauth, tools: t.tools, audit: t.audit });
  const transport = new StreamableHTTPClientTransport(new URL(issuer + "/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => handler(new Request(input, init)),
  });
  const client = new Client({ name: "test-client", version: "1" });
  try {
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe("agd");
    const listed = await client.listTools();
    expect(listed.tools.map(t => t.name)).toEqual(["list_sessions", "get_session", "get_last_reply"]);
    const response = await client.callTool({ name: "list_sessions", arguments: {} });
    expect(JSON.stringify(response)).toContain("claude:local");
    const denied = await client.callTool({ name: "send_message", arguments: { id: "claude:local", text: "forbidden" } });
    expect(denied.isError).toBe(true);
    expect(t.sent).toHaveLength(0);
    expect(t.events.some(e => e.event === "tool_end" && e.tool === "send_message" && e.result === "error")).toBe(true);
  } finally { await client.close(); }
});

test("HTTP OAuth flow exposes metadata, registers, authorizes and exchanges a form without logging secrets", async () => {
  const f = oauthFixture(true);
  const t = toolFixture();
  const path = join(temporary(), "audit.log");
  const handler = createMcpHandler({ oauth: f.oauth, tools: t.tools, audit: createAudit(path) });
  const request = (route: string, init?: RequestInit) => handler(new Request(issuer + route, init), "127.0.0.1");
  const metadata = await (await request("/.well-known/oauth-protected-resource/mcp")).json();
  expect(metadata.resource).toBe(issuer + "/mcp");
  expect(metadata.authorization_servers).toEqual([issuer]);
  expect((await (await request("/.well-known/oauth-authorization-server")).json()).code_challenge_methods_supported).toEqual(["S256"]);
  const registered = await request("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect] }) });
  expect(registered.status).toBe(201);
  const client = await registered.json();
  const params = f.params(); params.set("client_id", client.client_id);
  const page = await request("/authorize?" + params);
  expect(page.headers.get("referrer-policy")).toBe("same-origin");
  const ticket = (await page.text()).match(/name="ticket" value="([^"]+)"/)![1];
  const authorized = await request("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: issuer }, body: new URLSearchParams({ ticket, passphrase: f.options.passphrase }) });
  expect(authorized.status).toBe(303);
  const code = new URL(authorized.headers.get("location")!).searchParams.get("code")!;
  const response = await request("/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
    grant_type: "authorization_code", client_id: client.client_id, redirect_uri: redirect, code, code_verifier: verifier, resource: issuer + "/mcp",
  }) });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const tokens = await response.json();
  expect(f.oauth.authenticate(tokens.access_token)).toBeDefined();
  const audit = readFileSync(path, "utf8");
  for (const secret of [tokens.access_token, tokens.refresh_token, code, ticket, f.options.passphrase, verifier]) expect(audit).not.toContain(secret);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(audit.trim().split("\n").map(l => JSON.parse(l)).filter(e => e.event === "request_end")).toHaveLength(6);
});

test("HTTP rejects untrusted Origin, DNS rebinding hosts and large registration bodies", async () => {
  const f = oauthFixture(); const t = toolFixture(false);
  const handler = createMcpHandler({ oauth: f.oauth, tools: t.tools, audit: t.audit });
  expect((await handler(new Request(issuer + "/authorize", { headers: { Origin: "https://evil.example" } }))).status).toBe(403);
  expect((await handler(new Request("https://evil.example/mcp"))).status).toBe(403);
  const large = await handler(new Request(issuer + "/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(65537) }));
  expect(large.status).toBe(413);
});

test("MCP is opt-in and refuses missing required configuration before opening a listener", () => {
  expect(startMcpServer({})).toBeUndefined();
  expect(startMcpServer({ AGD_MCP: "0" })).toBeUndefined();
  expect(() => startMcpServer({ AGD_MCP: "1" })).toThrow("required");
  expect(() => startMcpServer({ AGD_MCP: "1", AGD_MCP_PUBLIC_URL: issuer, AGD_MCP_PASSPHRASE: "test", AGD_MCP_PORT: "0" })).toThrow("Invalid AGD_MCP_PORT");
});

import { clientIp } from "../web/mcp/server";
test("clientIp trusts cf-connecting-ip only from loopback", () => {
  const req = new Request("http://127.0.0.1:8790/mcp", { headers: { "cf-connecting-ip": "203.0.113.5" } });
  expect(clientIp(req, "127.0.0.1")).toBe("203.0.113.5");
  expect(clientIp(req, "192.0.2.9")).toBe("192.0.2.9");
  expect(clientIp(new Request("http://x/", { headers: { "cf-connecting-ip": "bad value" } }), "127.0.0.1")).toBe("127.0.0.1");
});

test("consent page lets browsers submit with a real Origin and follow the redirect to the registered client", async () => {
  const f = oauthFixture();
  const t = toolFixture(false);
  const handler = createMcpHandler({ oauth: f.oauth, tools: t.tools, audit: t.audit });
  const { client_id } = f.oauth.register({ client_name: "t", redirect_uris: [redirect] }, "ip");
  const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: issuer + "/mcp" });
  const page = await handler(new Request(issuer + "/authorize?" + q));
  expect(page.status).toBe(200);
  expect(page.headers.get("referrer-policy")).toBe("same-origin");
  expect(page.headers.get("content-security-policy")).toContain(`form-action 'self' ${new URL(redirect).origin};`);
  // Origin: null は引き続き拒否する
  expect((await handler(new Request(issuer + "/authorize", { method: "POST", headers: { Origin: "null" } }))).status).toBe(403);
  // 登録されていない戻り先では画面を出さない
  q.set("redirect_uri", "https://evil.example/cb");
  expect((await handler(new Request(issuer + "/authorize?" + q))).status).toBe(400);
});
