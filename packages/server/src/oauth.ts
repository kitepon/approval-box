// Remote MCP authorization: OAuth 2.1 authorization server and token store (docs/architecture/remote-mcp-oauth.md).
// Approval reuses connector pairing: the parent app claims the pairing row and that makes the connection (accounts.claimPairing).
import { createHash } from "node:crypto";
import type { Accounts } from "./accounts.ts";
import { type FetchDocument, fetchDocument, isLoopback, parseClientId, parseClientMetadata, redirectAllowed } from "./cimd.ts";
import { type Db, all, get, run, tx } from "./db.ts";
import type { Connection } from "./decisions.ts";
import { ApiError } from "./errors.ts";
import type { EventHub } from "./events.ts";
import { hash, now, secret, uuid } from "./ids.ts";

export const REQUEST_MS = 600_000;
const CODE_MS = 60_000;
export const ACCESS_SECONDS = 3600;
const REFRESH_MS = 90 * 86400_000;
/** A used refresh token is still accepted this long after its first use (a lost response is retried). */
export const REFRESH_OVERLAP_MS = 60_000;
const LABEL_MAX = 100;

export class OAuthError extends Error {
  readonly code: string;
  constructor(code: string, description: string) {
    super(description);
    this.code = code;
  }
}

type RequestRow = {
  id: string; pairing_id: string; secret_hash: string; client_id: string; client_name: string; redirect_uri: string; code_challenge: string; state: string | null;
  code_hash: string | null; code_expires_at: string | null; used_at: string | null; grant_id: string | null; expires_at: string;
};
type JoinedRequest = RequestRow & { pairing_status: string; code: string; connection_id: string | null };
type TokenRow = { token_hash: string; grant_id: string; kind: "access" | "refresh"; expires_at: string; used_at: string | null; parent: string | null; spent: number; connection_id: string; client_id: string; resource: string; user_id: string };

const after = (ms: number) => new Date(Date.now() + ms).toISOString();

/** The name shown on the approval screen: only the client's own name is cut, never the hosts, and it cannot imitate them. */
export function connectionLabel(clientName: string, clientHost: string, redirectHost: string): string {
  const suffix = `（${clientHost} → ${redirectHost}）`;
  const name = clientName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/[(（]/g, "[").replace(/[)）]/g, "]").replace(/→/g, "-").trim();
  return `${[...name].slice(0, Math.max(10, LABEL_MAX - suffix.length)).join("")}${suffix}`;
}

export type AuthorizeResult = { redirect: string } | { invalid: true };

export class OAuth {
  readonly issuer: string;
  readonly resource: string;
  private readonly db: Db;
  private readonly accounts: Accounts;
  private readonly events: EventHub;
  private readonly fetchDocument: FetchDocument;

  constructor(db: Db, accounts: Accounts, events: EventHub, publicUrl: string, fetcher: FetchDocument = fetchDocument) {
    this.db = db;
    this.accounts = accounts;
    this.events = events;
    this.issuer = publicUrl;
    this.resource = `${publicUrl}/mcp`;
    this.fetchDocument = fetcher;
  }

  resourceMetadata() {
    return { resource: this.resource, authorization_servers: [this.issuer], scopes_supported: ["mcp"], bearer_methods_supported: ["header"], resource_name: "Approval Box" };
  }

  serverMetadata() {
    return {
      issuer: this.issuer, authorization_endpoint: `${this.issuer}/oauth/authorize`, token_endpoint: `${this.issuer}/oauth/token`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["mcp"], client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  challenge(invalidToken: boolean): string {
    return `Bearer ${invalidToken ? 'error="invalid_token", ' : ""}resource_metadata="${this.issuer}/.well-known/oauth-protected-resource", scope="mcp"`;
  }

  private isResource(value: string): boolean {
    try { return new URL(value).href === new URL(this.resource).href; } catch { return false; }
  }

  private redirect(uri: string, state: string | null, params: Record<string, string>): string {
    const url = new URL(uri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (state !== null) url.searchParams.set("state", state);
    url.searchParams.set("iss", this.issuer);
    return url.href;
  }

  /** `invalid` = the client or its redirect_uri is not proven, so nothing may be sent there. */
  async authorize(query: URLSearchParams): Promise<AuthorizeResult> {
    const clientId = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    const state = query.get("state");
    const clientUrl = parseClientId(clientId, new URL(this.issuer).host);
    if (!clientUrl || !redirectUri || redirectUri.length > 2048 || (state?.length ?? 0) > 1024) return { invalid: true };
    const client = await this.fetchDocument(clientUrl).then((d) => parseClientMetadata(d, clientId), () => undefined);
    const target = client && redirectAllowed(redirectUri, client.redirect_uris);
    if (!client || !target) return { invalid: true };
    const fail = (error: string) => ({ redirect: this.redirect(redirectUri, state, { error }) });
    if (query.get("response_type") !== "code") return fail("unsupported_response_type");
    const challenge = query.get("code_challenge") ?? "";
    if (query.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request");
    if (!this.isResource(query.get("resource") ?? "")) return fail("invalid_target");
    if ((query.get("scope") ?? "").split(" ").some((s) => s !== "" && s !== "mcp")) return fail("invalid_scope");
    const id = uuid();
    const browserSecret = secret("kor");
    const label = connectionLabel(client.client_name, clientUrl.hostname, target.hostname);
    tx(this.db, () => {
      const pairing = this.accounts.startPairing(label, null, [], this.issuer);
      const expires = after(REQUEST_MS);
      run(this.db, "update pairings set expires_at = ? where id = ?", expires, pairing.pairing_id);
      run(this.db, "insert into oauth_requests (id, pairing_id, secret_hash, client_id, client_name, redirect_uri, code_challenge, state, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, pairing.pairing_id, hash(browserSecret), clientId, label, redirectUri, challenge, state, expires);
    });
    return { redirect: `${this.issuer}/oauth/wait#r=${id}&s=${browserSecret}` };
  }

  private request(id: string, browserSecret: string): JoinedRequest {
    const row = get<JoinedRequest>(this.db, "select r.*, p.status as pairing_status, p.code as code, p.connection_id as connection_id from oauth_requests r join pairings p on p.id = r.pairing_id where r.id = ?", id);
    if (!row || row.secret_hash !== hash(browserSecret)) throw new ApiError("not_found", "その接続の要求は見つかりません。");
    return row;
  }

  /** The wait page's poll. Each read of an approved request replaces the unused code. */
  status(id: string, browserSecret: string) {
    const row = this.request(id, browserSecret);
    const redirectHost = new URL(row.redirect_uri).hostname;
    const base = { client_name: row.client_name, redirect_host: redirectHost, loopback: isLoopback(new URL(row.redirect_uri)), expires_at: row.expires_at };
    if (row.pairing_status === "rejected") return { ...base, status: "denied" as const, redirect: this.redirect(row.redirect_uri, row.state, { error: "access_denied" }) };
    if (row.used_at) return { ...base, status: "used" as const };
    if (row.expires_at < now()) return { ...base, status: "expired" as const };
    if (row.pairing_status === "waiting") return { ...base, status: "waiting" as const, code: row.code, qr_url: `${this.issuer}/pair?c=${row.code}` };
    const code = secret("koc");
    run(this.db, "update oauth_requests set code_hash = ?, code_expires_at = ? where id = ?", hash(code), after(CODE_MS), row.id);
    return { ...base, status: "approved" as const, redirect: this.redirect(row.redirect_uri, row.state, { code }) };
  }

  cancel(id: string, browserSecret: string) {
    const row = this.request(id, browserSecret);
    run(this.db, "update pairings set status = 'rejected' where id = ? and status = 'waiting'", row.pairing_id);
    return this.status(id, browserSecret);
  }

  /** The server itself ends a connection (replay, abandoned or expired grant). */
  private drop(connectionId: string) {
    const conn = get<{ user_id: string }>(this.db, "select user_id from connections where id = ? and revoked_at is null", connectionId);
    if (!conn) return;
    this.accounts.revokeConnection(conn.user_id, connectionId);
    this.events.publish(conn.user_id, "setup.updated", {});
  }

  private issue(grantId: string, parent: string | null) {
    const access = secret("kat");
    const refresh = secret("krt");
    for (const [token, kind, ms] of [[access, "access", ACCESS_SECONDS * 1000], [refresh, "refresh", REFRESH_MS]] as const) {
      run(this.db, "insert into oauth_tokens (token_hash, grant_id, kind, expires_at, parent) values (?, ?, ?, ?, ?)", hash(token), grantId, kind, after(ms), parent);
    }
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: "mcp" };
  }

  /** A token issued from a refresh token was used: that older one stops being accepted after the overlap. */
  private spend(parent: string | null) {
    if (parent) run(this.db, "update oauth_tokens set spent = 1 where token_hash = ? and spent = 0", parent);
  }

  token(form: URLSearchParams) {
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") return this.exchange(form);
    if (grantType === "refresh_token") return this.refresh(form);
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }

  private exchange(form: URLSearchParams) {
    const invalid = new OAuthError("invalid_grant", "the code is not valid");
    const row = get<JoinedRequest>(this.db, "select r.*, p.status as pairing_status, p.code as code, p.connection_id as connection_id from oauth_requests r join pairings p on p.id = r.pairing_id where r.code_hash = ?", hash(form.get("code") ?? ""));
    if (!row || !row.connection_id || row.client_id !== form.get("client_id")) throw invalid;
    if (row.used_at) { this.drop(row.connection_id); throw invalid; }
    const verifier = form.get("code_verifier") ?? "";
    if (row.code_expires_at! < now() || row.expires_at < now() || row.redirect_uri !== form.get("redirect_uri")
      || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || createHash("sha256").update(verifier).digest("base64url") !== row.code_challenge) throw invalid;
    if (!this.isResource(form.get("resource") ?? "")) throw new OAuthError("invalid_target", "resource must be this server's /mcp");
    if (!get(this.db, "select 1 from connections where id = ? and revoked_at is null", row.connection_id)) throw invalid;
    return tx(this.db, () => {
      const grantId = uuid();
      run(this.db, "insert into oauth_grants (id, connection_id, client_id, resource, created_at) values (?, ?, ?, ?, ?)", grantId, row.connection_id, row.client_id, this.resource, now());
      run(this.db, "update oauth_requests set used_at = ?, grant_id = ? where id = ?", now(), grantId, row.id);
      return this.issue(grantId, null);
    });
  }

  private tokenRow(token: string, kind: TokenRow["kind"]) {
    return get<TokenRow>(this.db, `select t.*, g.connection_id, g.client_id, g.resource, c.user_id from oauth_tokens t
      join oauth_grants g on g.id = t.grant_id join connections c on c.id = g.connection_id and c.revoked_at is null
      where t.token_hash = ? and t.kind = ?`, hash(token), kind);
  }

  private refresh(form: URLSearchParams) {
    const invalid = new OAuthError("invalid_grant", "the refresh token is not valid");
    const row = this.tokenRow(form.get("refresh_token") ?? "", "refresh");
    if (!row || row.client_id !== form.get("client_id") || row.expires_at < now()) throw invalid;
    const resource = form.get("resource");
    if (resource !== null && !this.isResource(resource)) throw new OAuthError("invalid_target", "resource must be this server's /mcp");
    // Deliberate deviation from OAuth 2.1 draft-13 4.3.1: a used token is accepted again while nothing issued from it was used, or within the overlap.
    if (row.used_at && row.spent && Date.now() - Date.parse(row.used_at) > REFRESH_OVERLAP_MS) { this.drop(row.connection_id); throw invalid; }
    return tx(this.db, () => {
      run(this.db, "update oauth_tokens set used_at = coalesce(used_at, ?) where token_hash = ?", now(), row.token_hash);
      this.spend(row.parent);
      return this.issue(row.grant_id, row.token_hash);
    });
  }

  /** `/mcp`: the connection behind an access token issued for this resource. */
  async connectionByAccessToken(token: string): Promise<Connection | undefined> {
    const row = this.tokenRow(token, "access");
    if (!row || row.expires_at < now() || row.resource !== this.resource) return;
    this.spend(row.parent);
    return this.accounts.connectionById(row.connection_id);
  }

  /** Hourly, before accounts.prunePairings(): abandoned approvals and expired grants leave no connection behind. */
  sweep() {
    const at = now();
    for (const r of all<{ connection_id: string }>(this.db, "select p.connection_id from oauth_requests r join pairings p on p.id = r.pairing_id where r.expires_at < ? and r.grant_id is null and p.status = 'claimed' and p.connection_id is not null", at)) this.drop(r.connection_id);
    run(this.db, "delete from oauth_requests where expires_at < ?", at);
    for (const g of all<{ connection_id: string }>(this.db, "select connection_id from oauth_grants g where not exists (select 1 from oauth_tokens t where t.grant_id = g.id and t.kind = 'refresh' and t.expires_at >= ?)", at)) this.drop(g.connection_id);
    run(this.db, "delete from oauth_tokens where expires_at < ?", at);
  }
}
