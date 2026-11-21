import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { OAuth, pkceChallenge } from "../web/mcp/oauth";
import { oauthFixture, redirect, verifier } from "./mcp-fixture";

test("OAuth requires S256 and verifies PKCE before issuing a single-use code token", () => {
  const f = oauthFixture();
  const plain = f.params(); plain.set("code_challenge_method", "plain");
  expect(() => f.oauth.authorizationPage(plain, "ip")).toThrow("invalid_request");
  plain.delete("code_challenge_method");
  expect(() => f.oauth.authorizationPage(plain, "ip")).toThrow("invalid_request");
  const { code, location, ticket } = f.code();
  expect(location.searchParams.get("state")).toBe("state with & and 日本語");
  expect(location.searchParams.get("iss")).toBe(f.oauth.issuer);
  expect(() => f.oauth.authorize(new URLSearchParams({ ticket, passphrase: f.options.passphrase }), "ip")).toThrow("invalid_request");
  const params = f.tokenParams(code);
  params.set("code_verifier", "b".repeat(64));
  expect(() => f.oauth.token(params)).toThrow("invalid_grant");
  params.set("code_verifier", verifier);
  const tokens = f.oauth.token(params);
  expect(tokens.expires_in).toBe(3600);
  expect(f.oauth.authenticate(tokens.access_token)?.client).toBe(f.client.client_id);
  expect(() => f.oauth.token(params)).toThrow("invalid_grant");
  expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("redirect_uri is exact at authorization and token exchange; codes bind to client and resource", () => {
  const f = oauthFixture();
  const params = f.params(); params.set("redirect_uri", redirect + "/");
  expect(() => f.oauth.authorizationPage(params, "ip")).toThrow("invalid_redirect_uri");
  const exchange = f.tokenParams(); exchange.set("redirect_uri", redirect + "?x=1");
  expect(() => f.oauth.token(exchange)).toThrow("invalid_grant");
  exchange.set("redirect_uri", redirect); exchange.set("resource", "https://evil.example/mcp");
  expect(() => f.oauth.token(exchange)).toThrow("invalid_target");
  const other = f.oauth.register({ redirect_uris: [redirect] }, "ip");
  exchange.set("resource", f.oauth.resource); exchange.set("client_id", other.client_id);
  expect(() => f.oauth.token(exchange)).toThrow("invalid_grant");
  expect(() => f.oauth.register({ redirect_uris: ["javascript:alert(1)"] }, "ip")).toThrow("invalid_redirect_uri");
  expect(() => f.oauth.register({ redirect_uris: [redirect + "#fragment"] }, "ip")).toThrow("invalid_redirect_uri");
});

test("refresh tokens rotate, invalidate the old pair and survive restart as hashes with mode 0600", () => {
  const f = oauthFixture(true);
  const first = f.oauth.token(f.tokenParams());
  const persisted = readFileSync(f.path, "utf8");
  expect(persisted).not.toContain(first.access_token);
  expect(persisted).not.toContain(first.refresh_token);
  expect(persisted).not.toContain(f.options.passphrase);
  expect(statSync(f.path).mode & 0o777).toBe(0o600);
  const restarted = new OAuth(f.options);
  expect(restarted.authenticate(first.access_token)).toBeDefined();
  const params = new URLSearchParams({ grant_type: "refresh_token", client_id: f.client.client_id, refresh_token: first.refresh_token });
  const next = restarted.token(params);
  expect(next.refresh_token).not.toBe(first.refresh_token);
  expect(next.access_token).not.toBe(first.access_token);
  expect(restarted.authenticate(first.access_token)).toBeUndefined();
  const reloaded = new OAuth(f.options);
  expect(reloaded.authenticate(next.access_token)).toBeDefined();
  expect(() => reloaded.token(params)).toThrow("invalid_grant");
  expect(reloaded.authenticate(next.access_token)).toBeUndefined();
  expect(new OAuth(f.options).authenticate(next.access_token)).toBeUndefined();
});

test("authorization codes, consent tickets, access tokens and refresh tokens expire", () => {
  const f = oauthFixture();
  const tokens = f.oauth.token(f.tokenParams());
  const code = f.code().code;
  const ticket = f.oauth.authorizationPage(f.params(), "ip").match(/name="ticket" value="([^"]+)"/)![1];
  f.advance(5 * 60_000);
  expect(() => f.oauth.token(f.tokenParams(code))).toThrow("invalid_grant");
  expect(() => f.oauth.authorize(new URLSearchParams({ ticket, passphrase: f.options.passphrase }), "ip")).toThrow("invalid_request");
  f.advance(55 * 60_000);
  expect(f.oauth.authenticate(tokens.access_token)).toBeUndefined();
  f.advance(29 * 24 * 60 * 60_000 + 23 * 60 * 60_000);
  expect(() => f.oauth.token(new URLSearchParams({ grant_type: "refresh_token", client_id: f.client.client_id, refresh_token: tokens.refresh_token }))).toThrow("invalid_grant");
});

test("failed passphrases are limited per IP and consent HTML escapes registered values", () => {
  const f = oauthFixture();
  const html = f.oauth.authorizationPage(f.params(), "ip");
  expect(html).toContain("Test &lt;client&gt;");
  expect(html).not.toContain(f.options.passphrase);
  const ticket = html.match(/name="ticket" value="([^"]+)"/)![1];
  for (let i = 0; i < 5; i++) expect(() => f.oauth.authorize(new URLSearchParams({ ticket, passphrase: "wrong" }), "ip")).toThrow("access_denied");
  expect(() => f.oauth.authorize(new URLSearchParams({ ticket, passphrase: f.options.passphrase }), "ip")).toThrow("rate_limit_exceeded");
  expect(() => f.oauth.authorizationPage(f.params(), "different-ip")).not.toThrow();
  f.advance(15 * 60_000);
  expect(() => f.oauth.authorizationPage(f.params(), "ip")).not.toThrow();
});

test("refresh cannot broaden an approved read-only scope", () => {
  const f = oauthFixture(true);
  const params = f.params(); params.set("scope", "agd:read offline_access");
  const tokens = f.oauth.token(f.tokenParams(f.code(params).code));
  expect(f.oauth.authenticate(tokens.access_token)?.scope).not.toContain("agd:write");
  expect(() => f.oauth.token(new URLSearchParams({ grant_type: "refresh_token", client_id: f.client.client_id, refresh_token: tokens.refresh_token, scope: "agd:read agd:write" }))).toThrow("invalid_scope");
});
