import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RateLimit } from "./rate-limit";

const ACCESS_MS = 60 * 60_000;
const REFRESH_MS = 30 * 24 * 60 * 60_000;
const CODE_MS = 5 * 60_000;
const opaque = () => randomBytes(32).toString("base64url");
export const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
export const pkceChallenge = (value: string) => createHash("sha256").update(value).digest("base64url");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(tokenHash(a), "hex"), Buffer.from(tokenHash(b), "hex"));
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export class OAuthError extends Error {
  constructor(public error: string, public status = 400) { super(error); }
}
type Client = { client_id: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: "none" };
type Grant = { client: string; redirect: string; challenge: string; state: string | null; scope: string; expires: number };
type Tokens = { client: string; scope: string; resource: string; family: string; accessHash: string; refreshHash: string; accessExpires: number; refreshExpires: number };
type SpentRefresh = { hash: string; client: string; family: string; expires: number };
type Store = { version: 1; issuer: string; clients: Client[]; tokens: Tokens[]; spent: SpentRefresh[] };
export type Principal = { client: string; scope: string };
export type OAuthOptions = { publicUrl: string; passphrase: string; tokenPath: string; write: boolean; now?: () => number };

export function validatePublicUrl(value: string): string {
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/")
    throw new Error("AGD_MCP_PUBLIC_URL must be an HTTPS origin, for example https://mcp.example.com");
  return u.origin;
}

function validRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return !u.hash && !u.username && !u.password && (u.protocol === "https:"
      || (u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)));
  } catch { return false; }
}

export class OAuth {
  readonly issuer: string;
  readonly resource: string;
  readonly scopes: string[];
  private store: Store;
  private codes = new Map<string, Grant>();
  private consents = new Map<string, Grant>();
  private now: () => number;
  private failures: RateLimit;
  private registrations: RateLimit;
  private pages: RateLimit;

  constructor(private options: OAuthOptions) {
    this.issuer = validatePublicUrl(options.publicUrl);
    this.resource = `${this.issuer}/mcp`;
    if (!options.passphrase.trim()) throw new Error("AGD_MCP_PASSPHRASE is required");
    this.now = options.now ?? Date.now;
    this.failures = new RateLimit(5, 15 * 60_000, this.now);
    this.registrations = new RateLimit(20, 60 * 60_000, this.now);
    this.pages = new RateLimit(60, 60_000, this.now);
    this.scopes = ["agd:read", ...(options.write ? ["agd:write"] : []), "offline_access"];
    mkdirSync(dirname(options.tokenPath), { recursive: true, mode: 0o700 });
    this.store = { version: 1, issuer: this.issuer, clients: [], tokens: [], spent: [] };
    if (existsSync(options.tokenPath)) {
      const fd = openSync(options.tokenPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        fchmodSync(fd, 0o600);
        const saved: Store = JSON.parse(readFileSync(fd, "utf8"));
        if (saved.version !== 1 || saved.issuer !== this.issuer || !Array.isArray(saved.clients) || !Array.isArray(saved.tokens) || !Array.isArray(saved.spent))
          throw new Error("Invalid MCP token store or changed AGD_MCP_PUBLIC_URL; move the store aside and authorize again");
        this.store = saved;
      } finally { closeSync(fd); }
    }
    this.save();
  }

  private prune() {
    const now = this.now();
    this.store.tokens = this.store.tokens.filter(t => t.refreshExpires > now);
    this.store.spent = this.store.spent.filter(t => t.expires > now);
    for (const map of [this.codes, this.consents]) for (const [key, value] of map) if (value.expires <= now) map.delete(key);
  }

  private save() {
    this.prune();
    const temporary = `${this.options.tokenPath}.${opaque()}.tmp`;
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(this.store)); } finally { closeSync(fd); }
    try { renameSync(temporary, this.options.tokenPath); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }

  authenticate(value: string): Principal | undefined {
    const hash = tokenHash(value);
    const t = this.store.tokens.find(t => t.accessHash === hash && t.accessExpires > this.now() && t.refreshExpires > this.now() && t.resource === this.resource);
    return t ? { client: t.client, scope: t.scope } : undefined;
  }

  private checkResource(value: string | null) {
    if (value !== null && value !== this.resource) throw new OAuthError("invalid_target");
  }

  private client(id: string | null): Client {
    const c = this.store.clients.find(c => c.client_id === id);
    if (!c) throw new OAuthError("invalid_client", 401);
    return c;
  }

  register(body: Record<string, unknown>, ip: string): Client {
    if (!this.registrations.take(ip)) throw new OAuthError("rate_limit_exceeded", 429);
    if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10 || !body.redirect_uris.every(validRedirect))
      throw new OAuthError("invalid_redirect_uri");
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") throw new OAuthError("invalid_client_metadata");
    if (body.grant_types !== undefined && (!Array.isArray(body.grant_types) || body.grant_types.some(t => !["authorization_code", "refresh_token"].includes(t)))) throw new OAuthError("invalid_client_metadata");
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || body.response_types.some(t => t !== "code"))) throw new OAuthError("invalid_client_metadata");
    if (this.store.clients.length >= 1000) throw new OAuthError("registration_limit_reached", 429);
    const c: Client = { client_id: opaque(), client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "MCP client",
      redirect_uris: [...new Set(body.redirect_uris)], token_endpoint_auth_method: "none" };
    this.store.clients.push(c);
    this.save();
    return c;
  }

  authorizationPage(params: URLSearchParams, ip: string): string {
    for (const key of params.keys()) if (params.getAll(key).length !== 1) throw new OAuthError("invalid_request");
    if (!this.pages.take(ip) || !this.failures.allowed(ip)) throw new OAuthError("rate_limit_exceeded", 429);
    this.prune();
    const c = this.client(params.get("client_id"));
    const redirect = params.get("redirect_uri") ?? "";
    // Never redirect an invalid request, even if it supplied a state value.
    if (!c.redirect_uris.includes(redirect)) throw new OAuthError("invalid_redirect_uri");
    if (params.get("response_type") !== "code") throw new OAuthError("unsupported_response_type");
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new OAuthError("invalid_request");
    this.checkResource(params.get("resource"));
    const scope = params.get("scope") ?? this.scopes.join(" ");
    if (!scope.split(" ").every(s => this.scopes.includes(s)) || !scope.split(" ").includes("agd:read")) throw new OAuthError("invalid_scope");
    if (this.consents.size >= 1000) throw new OAuthError("rate_limit_exceeded", 429);
    const ticket = opaque();
    this.consents.set(tokenHash(ticket), { client: c.client_id, redirect, challenge, scope, state: params.get("state"), expires: this.now() + CODE_MS });
    const writing = scope.split(" ").includes("agd:write");
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>agd MCP authorization</title></head><body>
<h1>agd MCP</h1><p>接続先: ${escapeHtml(c.client_name)}</p><p>${writing ? "書き込みを許可します。外部から端末へ入力・許可応答・割り込み・新規起動ができます。" : "セッションと会話の読み取りを許可します。"}</p>
<p>Redirect: ${escapeHtml(redirect)}</p><form action="/authorize" method="post"><input type="hidden" name="ticket" value="${ticket}">
<label>合言葉 <input type="password" name="passphrase" autocomplete="current-password" required autofocus></label><button type="submit">許可する / Authorize</button></form></body></html>`;
  }

  authorize(params: URLSearchParams, ip: string): string {
    if (!this.failures.allowed(ip)) throw new OAuthError("rate_limit_exceeded", 429);
    this.prune();
    const hash = tokenHash(params.get("ticket") ?? "");
    const grant = this.consents.get(hash);
    if (!grant) throw new OAuthError("invalid_request");
    if (!equal(params.get("passphrase") ?? "", this.options.passphrase)) {
      this.failures.take(ip);
      throw new OAuthError("access_denied", 403);
    }
    this.consents.delete(hash);
    if (this.codes.size >= 1000) throw new OAuthError("rate_limit_exceeded", 429);
    const code = opaque();
    this.codes.set(tokenHash(code), { ...grant, expires: this.now() + CODE_MS });
    const redirect = new URL(grant.redirect);
    redirect.searchParams.set("code", code);
    redirect.searchParams.set("iss", this.issuer);
    if (grant.state !== null) redirect.searchParams.set("state", grant.state);
    return redirect.toString();
  }

  token(params: URLSearchParams) {
    this.prune();
    const c = this.client(params.get("client_id"));
    this.checkResource(params.get("resource"));
    let scope: string;
    let previous: Tokens | undefined;
    if (params.get("grant_type") === "authorization_code") {
      const hash = tokenHash(params.get("code") ?? "");
      const grant = this.codes.get(hash);
      if (!grant || grant.client !== c.client_id || grant.redirect !== params.get("redirect_uri")) throw new OAuthError("invalid_grant");
      const verifier = params.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !equal(pkceChallenge(verifier), grant.challenge)) throw new OAuthError("invalid_grant");
      this.codes.delete(hash);
      scope = grant.scope;
    } else if (params.get("grant_type") === "refresh_token") {
      const hash = tokenHash(params.get("refresh_token") ?? "");
      previous = this.store.tokens.find(t => t.refreshHash === hash && t.client === c.client_id && t.resource === this.resource);
      if (!previous) {
        // A reused rotated token signals a compromised grant. Revoke its
        // current descendant too, including after a server restart.
        const replay = this.store.spent.find(t => t.hash === hash && t.client === c.client_id);
        if (replay) {
          this.store.tokens = this.store.tokens.filter(t => t.family !== replay.family);
          this.save();
        }
        throw new OAuthError("invalid_grant");
      }
      scope = params.get("scope") ?? previous.scope;
      if (!scope.split(" ").every(s => previous!.scope.split(" ").includes(s))) throw new OAuthError("invalid_scope");
    } else throw new OAuthError("unsupported_grant_type");
    if (!scope.split(" ").every(s => this.scopes.includes(s))) throw new OAuthError("invalid_scope");
    const access_token = opaque(), refresh_token = opaque();
    if (previous) {
      this.store.tokens = this.store.tokens.filter(t => t !== previous);
      this.store.spent.push({ hash: previous.refreshHash, client: c.client_id, family: previous.family, expires: previous.refreshExpires });
    }
    this.store.tokens.push({ client: c.client_id, scope, resource: this.resource, family: previous?.family ?? tokenHash(access_token), accessHash: tokenHash(access_token), refreshHash: tokenHash(refresh_token),
      accessExpires: this.now() + ACCESS_MS, refreshExpires: this.now() + REFRESH_MS });
    this.save();
    return { access_token, refresh_token, token_type: "Bearer", expires_in: ACCESS_MS / 1000, scope };
  }

  metadata(protectedResource: boolean) {
    return protectedResource ? { resource: this.resource, authorization_servers: [this.issuer], bearer_methods_supported: ["header"],
      scopes_supported: this.scopes.filter(s => s !== "offline_access") } : {
      issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, registration_endpoint: `${this.issuer}/register`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"], scopes_supported: this.scopes, authorization_response_iss_parameter_supported: true,
    };
  }
}
