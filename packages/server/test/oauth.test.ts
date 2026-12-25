import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts.ts";
import { isGlobalAddress, parseClientId, parseClientMetadata, redirectAllowed } from "../src/cimd.ts";
import { all, get, openDb, run } from "../src/db.ts";
import { Decisions } from "../src/decisions.ts";
import { EventHub } from "../src/events.ts";
import { createApp } from "../src/http.ts";
import { createEntries } from "../src/keyholes.ts";
import { OAuth, REFRESH_OVERLAP_MS, connectionLabel } from "../src/oauth.ts";
import { webResponse } from "../src/web-static.ts";

const ISSUER = "https://kb.test";
const CLIENT_ID = "https://claude.ai/oauth/client.json";
const REDIRECT = "http://localhost/callback";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const DOC = { client_id: CLIENT_ID, client_name: "Claude Code", redirect_uris: [REDIRECT, "https://claude.ai/cb"], token_endpoint_auth_method: "none" };

async function setup(document: unknown = DOC) {
  const db = openDb(":memory:");
  const events = new EventHub(db);
  const userId = "00000000-0000-4000-8000-000000000001";
  const accounts = new Accounts(db, events, "off");
  accounts.createUser(userId);
  const decisions = new Decisions(db, events);
  const oauth = new OAuth(db, accounts, events, ISSUER, async () => document);
  const app = createApp({ db, accounts, decisions, events, publicUrl: ISSUER, oauth });
  const { session } = await accounts.issueSession(userId, "test");
  const authorize = (over: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries({ response_type: "code", client_id: CLIENT_ID, redirect_uri: "http://localhost:5555/callback", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ISSUER}/mcp`, state: "xyz", ...over })) if (v !== undefined) query.set(k, v);
    return app.request(`/oauth/authorize?${query}`);
  };
  const open = async () => {
    const res = await authorize();
    assert.equal(res.status, 303);
    const hash = new URLSearchParams(new URL(res.headers.get("location")!).hash.slice(1));
    const id = hash.get("r")!;
    const headers = { "x-request-secret": hash.get("s")! };
    const read = async () => (await app.request(`/oauth/requests/${id}`, { headers })).json() as Promise<Record<string, any>>;
    const cancel = async () => (await app.request(`/oauth/requests/${id}/cancel`, { method: "POST", headers })).json() as Promise<Record<string, any>>;
    return { id, headers, read, cancel };
  };
  /** What the parent app does: the existing pairing lookup and claim. */
  const approve = async (code: string) => {
    const found = accounts.lookupPairing(code);
    return (await accounts.claimPairing(userId, found.pairing_id)) as { connection_id: string };
  };
  const token = async (form: Record<string, string>) => {
    const res = await app.request("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    return { status: res.status, headers: res.headers, json: await res.json() as Record<string, any> };
  };
  const exchange = (code: string, over: Record<string, string> = {}) => token({ grant_type: "authorization_code", code, client_id: CLIENT_ID, redirect_uri: "http://localhost:5555/callback", code_verifier: VERIFIER, resource: `${ISSUER}/mcp`, ...over });
  const refresh = (value: string, over: Record<string, string> = {}) => token({ grant_type: "refresh_token", refresh_token: value, client_id: CLIENT_ID, ...over });
  const connect = async () => {
    const request = await open();
    const { connection_id } = await approve((await request.read()).code);
    const code = new URL((await request.read()).redirect).searchParams.get("code")!;
    const issued = await exchange(code);
    assert.equal(issued.status, 200);
    return { request, connection_id, code, ...issued.json as { access_token: string; refresh_token: string } };
  };
  const mcp = (bearer?: string) => app.request("/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const revoked = (id: string) => !get(db, "select 1 from connections where id = ? and revoked_at is null", id);
  return { db, events, accounts, decisions, oauth, app, userId, session, authorize, open, approve, token, exchange, refresh, connect, mcp, revoked };
}

/** Moves the first use of every used refresh token past the overlap. */
const age = (db: ReturnType<typeof openDb>) => run(db, "update oauth_tokens set used_at = ? where used_at is not null", new Date(Date.now() - REFRESH_OVERLAP_MS - 1000).toISOString());

test("metadata: both resource documents and the server document; app link files are unchanged", async () => {
  const { app } = await setup();
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const body = await (await app.request(path)).json() as Record<string, unknown>;
    assert.equal(body.resource, `${ISSUER}/mcp`);
    assert.deepEqual(body.authorization_servers, [ISSUER]);
  }
  const server = await (await app.request("/.well-known/oauth-authorization-server")).json() as Record<string, unknown>;
  assert.equal(server.issuer, ISSUER);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal((await app.request("/.well-known/assetlinks.json")).status, 404); // unconfigured, as before
});

test("happy path: authorize -> parent approves -> code -> token -> /mcp; the token opens nothing else", async () => {
  const ctx = await setup();
  const request = await ctx.open();
  const waiting = await request.read();
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.qr_url, `${ISSUER}/pair?c=${waiting.code}`);
  assert.equal(waiting.client_name, "Claude Code（claude.ai → localhost）");
  assert.equal(waiting.loopback, true);
  const { connection_id } = await ctx.approve(waiting.code);
  const approved = await request.read();
  assert.equal(approved.status, "approved");
  const redirect = new URL(approved.redirect);
  assert.equal(redirect.origin + redirect.pathname, "http://localhost:5555/callback");
  assert.equal(redirect.searchParams.get("state"), "xyz");
  assert.equal(redirect.searchParams.get("iss"), ISSUER);
  const issued = await ctx.exchange(redirect.searchParams.get("code")!);
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  assert.equal(issued.json.expires_in, 3600);
  assert.equal((await ctx.mcp(issued.json.access_token)).status, 200);
  assert.equal((await request.read()).status, "used");
  const listed = await ctx.accounts.connections(ctx.userId);
  assert.deepEqual(listed.map((c) => [c.id, c.kind, c.label]), [[connection_id, "device", "Claude Code（claude.ai → localhost）"]]);
  for (const path of ["/connector/v1/connection", "/v1/me"]) assert.equal((await ctx.app.request(path, { headers: { authorization: `Bearer ${issued.json.access_token}` } })).status, 401);
  assert.equal((await ctx.mcp(issued.json.refresh_token)).status, 401);
  // Nothing secret is stored as it was sent.
  const stored = JSON.stringify([all(ctx.db, "select * from oauth_tokens"), all(ctx.db, "select * from oauth_requests")]);
  for (const value of [issued.json.access_token, issued.json.refresh_token, redirect.searchParams.get("code")!]) assert.equal(stored.includes(value), false);
});

test("401 challenge: no token, wrong token, token for another resource, expired token", async () => {
  const ctx = await setup();
  const none = await ctx.mcp();
  assert.equal(none.status, 401);
  assert.equal(none.headers.get("www-authenticate"), `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource", scope="mcp"`);
  assert.match((await ctx.mcp("kat_nope")).headers.get("www-authenticate")!, /error="invalid_token", resource_metadata=/);
  const { access_token } = await ctx.connect();
  run(ctx.db, "update oauth_grants set resource = 'https://other.test/mcp'");
  assert.equal((await ctx.mcp(access_token)).status, 401);
  run(ctx.db, "update oauth_grants set resource = ?", `${ISSUER}/mcp`);
  assert.equal((await ctx.mcp(access_token)).status, 200);
  run(ctx.db, "update oauth_tokens set expires_at = '2000-01-01T00:00:00.000Z' where kind = 'access'");
  assert.equal((await ctx.mcp(access_token)).status, 401);
});

test("connection tokens: one that existed at the migration still opens /mcp, a new one does not; /connector/v1 takes both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-oauth-"));
  try {
    const path = join(dir, "db.sqlite");
    const before = openDb(path);
    const old = new Accounts(before, new EventHub(before), "off");
    const userId = old.createUser();
    const legacy = await old.issueToken(userId, "old", ISSUER);
    // Put the database back to the version before this migration.
    before.exec("drop table oauth_tokens; drop table oauth_grants; drop table oauth_requests; alter table connections drop column mcp_legacy; pragma user_version = 23");
    before.close();
    const db = openDb(path);
    const events = new EventHub(db);
    const accounts = new Accounts(db, events, "off");
    const app = createApp({ db, accounts, decisions: new Decisions(db, events), events, publicUrl: ISSUER });
    const fresh = await accounts.issueToken(userId, "new", ISSUER);
    const call = (path: string, token: string, body?: string) => app.request(path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, ...(body ? { body } : {}) });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    assert.equal((await call("/mcp", legacy.token, list)).status, 200);
    assert.equal((await call("/mcp", fresh.token, list)).status, 401);
    for (const token of [legacy.token, fresh.token]) assert.equal((await call("/connector/v1/connection", token)).status, 200);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("authorize: nothing goes to an unproven redirect_uri; a proven one gets the error", async () => {
  const ctx = await setup();
  const bad: Record<string, string | undefined>[] = [
    { client_id: "http://claude.ai/c.json" }, { client_id: "https://claude.ai" }, { client_id: `${ISSUER}/c.json` }, { redirect_uri: "https://evil.test/cb" },
    { redirect_uri: undefined }, { state: "s".repeat(1025) }, { redirect_uri: `http://localhost/${"a".repeat(2048)}` },
  ];
  for (const over of bad) {
    const res = await ctx.authorize(over);
    assert.equal(res.status, 400, JSON.stringify(over).slice(0, 80));
    assert.equal(res.headers.get("location"), null);
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
  }
  for (const [over, error] of [
    [{ response_type: "token" }, "unsupported_response_type"], [{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge_method: undefined }, "invalid_request"],
    [{ code_challenge: "short" }, "invalid_request"], [{ resource: undefined }, "invalid_target"], [{ resource: "https://other.test/mcp" }, "invalid_target"], [{ scope: "admin" }, "invalid_scope"],
  ] as const) {
    const location = new URL((await ctx.authorize(over)).headers.get("location")!);
    assert.equal(location.searchParams.get("error"), error);
    assert.equal(location.searchParams.get("state"), "xyz");
    assert.equal(location.searchParams.get("iss"), ISSUER);
  }
  assert.equal(all(ctx.db, "select * from pairings").length, 0);
});

test("request states: denied by parent, cancelled by page, expired, wrong secret, 60 s code replaced, window counted from approval", async () => {
  const ctx = await setup();
  const denied = await ctx.open();
  ctx.accounts.rejectPairing(ctx.userId, ctx.accounts.lookupPairing((await denied.read()).code).pairing_id);
  const rejected = await denied.read();
  assert.equal(rejected.status, "denied");
  assert.equal(new URL(rejected.redirect).searchParams.get("error"), "access_denied");

  const cancelled = await ctx.open();
  assert.equal((await cancelled.cancel()).status, "denied");

  const expired = await ctx.open();
  run(ctx.db, "update oauth_requests set expires_at = '2000-01-01T00:00:00.000Z' where id = ?", expired.id);
  assert.equal((await expired.read()).status, "expired");
  assert.equal((await ctx.app.request(`/oauth/requests/${expired.id}`, { headers: { "x-request-secret": "kor_wrong" } })).status, 404);
  assert.equal((await ctx.app.request(`/oauth/requests/${expired.id}`, { headers: expired.headers })).headers.get("cache-control"), "no-store");

  // Approved late in the waiting window: the exchange still has ten minutes from the approval.
  const late = await ctx.open();
  const soon = new Date(Date.now() + 2000).toISOString();
  run(ctx.db, "update oauth_requests set expires_at = ? where id = ?", soon, late.id);
  run(ctx.db, "update pairings set expires_at = ? where id = (select pairing_id from oauth_requests where id = ?)", soon, late.id);
  await ctx.approve((await late.read()).code);
  assert.ok(get<{ expires_at: string }>(ctx.db, "select expires_at from oauth_requests where id = ?", late.id)!.expires_at > new Date(Date.now() + 590_000).toISOString());
  assert.equal((await late.cancel()).status, "approved");
  const first = new URL((await late.read()).redirect).searchParams.get("code")!;
  run(ctx.db, "update oauth_requests set code_expires_at = '2000-01-01T00:00:00.000Z' where id = ?", late.id);
  assert.equal((await ctx.exchange(first)).json.error, "invalid_grant");
  const second = new URL((await late.read()).redirect).searchParams.get("code")!;
  assert.equal((await ctx.exchange(second, { code_verifier: "w".repeat(43) })).json.error, "invalid_grant");
  assert.equal((await ctx.exchange(second, { redirect_uri: "http://localhost:1/callback" })).json.error, "invalid_grant");
  assert.equal((await ctx.exchange(second, { client_id: "https://other.test/c.json" })).json.error, "invalid_grant");
  assert.equal((await ctx.exchange(second, { resource: "https://other.test/mcp" })).json.error, "invalid_target");
  assert.equal((await ctx.exchange(second)).status, 200);
});

test("exchange is refused once the ten minutes have passed, even with a code still in date", async () => {
  const ctx = await setup();
  const request = await ctx.open();
  await ctx.approve((await request.read()).code);
  const code = new URL((await request.read()).redirect).searchParams.get("code")!;
  run(ctx.db, "update oauth_requests set expires_at = '2000-01-01T00:00:00.000Z' where id = ?", request.id);
  assert.equal((await ctx.exchange(code)).json.error, "invalid_grant");
});

test("an OAuth approval keeps no connection token anywhere (nothing for a backup or a log to carry)", async () => {
  const ctx = await setup();
  const { connection_id } = await ctx.connect();
  assert.equal(get<{ token_hash: string | null }>(ctx.db, "select token_hash from connections where id = ?", connection_id)!.token_hash, null);
  assert.deepEqual(all(ctx.db, "select token from pairings where token is not null"), []);
});

test("pairing lookup: os is always a string (the native apps require it), for OAuth, registered clients and a connector without os", async () => {
  const ctx = await setup();
  const oauth = (await (await ctx.open()).read()).code;
  const bellteam = ctx.accounts.startPairing("BellTeam", null, [], ISSUER, "bellteam").code;
  const connector = (await (await ctx.app.request("/connector/v1/pairing", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_name: "pc", clients: ["codex"] }) })).json() as { code: string }).code;
  for (const code of [oauth, bellteam, connector]) {
    const res = await ctx.app.request(`/v1/pairing/lookup?code=${code}`, { headers: { authorization: `Bearer ${ctx.session}` } });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.os, "");
    for (const key of ["pairing_id", "device_name", "expires_at"]) assert.equal(typeof body[key], "string", key);
    assert.ok(Array.isArray(body.clients));
  }
});

test("too many authorizations show the wait page's notice; an unknown /oauth/requests path is JSON, never the web page", async () => {
  const ctx = await setup();
  for (let i = 0; i < 30; i++) assert.equal((await ctx.authorize()).status, 303);
  const limited = await ctx.authorize();
  assert.equal(limited.status, 303);
  assert.equal(limited.headers.get("location"), `${ISSUER}/oauth/wait#error=rate_limited`);
  const app = createApp({ db: ctx.db, accounts: ctx.accounts, decisions: ctx.decisions, events: ctx.events, publicUrl: ISSUER, oauth: ctx.oauth }, { staticHandler: (c) => c.html("<html></html>") });
  for (const path of ["/oauth/requests/", "/oauth/requests/x/y"]) {
    const res = await app.request(path);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get("content-type")!, /application\/json/, path);
  }
});

test("the same code twice revokes the grant and the connection", async () => {
  const ctx = await setup();
  const { code, connection_id, access_token } = await ctx.connect();
  assert.equal((await ctx.exchange(code)).json.error, "invalid_grant");
  assert.equal(ctx.revoked(connection_id), true);
  assert.equal((await ctx.mcp(access_token)).status, 401);
});

test("refresh: a lost response can be retried; after the overlap and a used successor it is a replay", async () => {
  const ctx = await setup();
  const { refresh_token, connection_id } = await ctx.connect();
  const first = await ctx.refresh(refresh_token);
  const again = await ctx.refresh(refresh_token); // within 60 s
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  for (const t of [first, again]) assert.equal((await ctx.mcp(t.json.access_token)).status, 200);
  assert.equal((await ctx.refresh(refresh_token)).status, 200); // used successor, still within 60 s
  age(ctx.db);
  assert.equal((await ctx.refresh(refresh_token)).json.error, "invalid_grant");
  assert.equal(ctx.revoked(connection_id), true);
  assert.equal((await ctx.mcp(first.json.access_token)).status, 401);
  assert.equal((await ctx.refresh(first.json.refresh_token)).json.error, "invalid_grant");
});

test("refresh: after the overlap an old token still works while nothing issued from it was used; other client or resource changes nothing", async () => {
  const ctx = await setup();
  const { refresh_token, connection_id } = await ctx.connect();
  assert.equal((await ctx.refresh(refresh_token)).status, 200);
  age(ctx.db);
  assert.equal((await ctx.refresh(refresh_token)).status, 200);
  assert.equal((await ctx.refresh(refresh_token, { client_id: "https://other.test/c.json" })).json.error, "invalid_grant");
  assert.equal((await ctx.refresh(refresh_token, { resource: "https://other.test/mcp" })).json.error, "invalid_target");
  assert.equal(ctx.revoked(connection_id), false);
});

test("token endpoint: only failures are limited (30 a minute per source)", async () => {
  const ctx = await setup();
  const { refresh_token } = await ctx.connect();
  for (let i = 0; i < 30; i++) assert.equal((await ctx.refresh("krt_wrong")).status, 400);
  const limited = await ctx.refresh("krt_wrong");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal((await ctx.refresh(refresh_token)).status, 200);
});

test("disconnect, account deletion and keyholes emptied erase the OAuth rows", async () => {
  const empty = (db: ReturnType<typeof openDb>) => ["oauth_requests", "oauth_grants", "oauth_tokens"].map((t) => all(db, `select * from ${t}`).length);
  const cases: [string, (ctx: Awaited<ReturnType<typeof setup>>, id: string) => void][] = [
    ["disconnect", (ctx, id) => ctx.accounts.revokeConnection(ctx.userId, id)],
    ["account deletion", (ctx) => ctx.accounts.deleteUser(ctx.userId)],
    ["emptied", (ctx) => createEntries({ db: ctx.db, accounts: ctx.accounts }).onEvent({ type: "emptied", entry: ctx.userId } as never)],
  ];
  for (const [name, act] of cases) {
    const ctx = await setup();
    const { access_token, refresh_token, connection_id } = await ctx.connect();
    act(ctx, connection_id);
    assert.deepEqual(empty(ctx.db), [0, 0, 0], name);
    assert.equal((await ctx.mcp(access_token)).status, 401, name);
    assert.equal((await ctx.refresh(refresh_token)).json.error, "invalid_grant", name);
  }
});

test("a connection kept for an undecided request still loses its OAuth access on disconnect", async () => {
  const ctx = await setup();
  const { access_token, connection_id } = await ctx.connect();
  run(ctx.db, "insert into decisions (id, user_id, connection_id, status, title, context, options, urgency, session_label, client, resume_phrase, created_at, updated_at, version, norm_title, via) values ('K-X', ?, ?, 'pending', 't', 'c', '[]', 'normal', 's', 'other', 'r', 'x', 'x', 1, 't', 'remote')", ctx.userId, connection_id);
  assert.equal(all(ctx.db, "select * from oauth_requests").length, 1);
  ctx.accounts.revokeConnection(ctx.userId, connection_id);
  assert.ok(get(ctx.db, "select 1 from connections where id = ?", connection_id));
  assert.equal(all(ctx.db, "select * from oauth_requests").length, 0);
  assert.equal(all(ctx.db, "select * from oauth_grants").length, 0);
  assert.equal((await ctx.mcp(access_token)).status, 401);
});

test("sweep: an approval never exchanged and a dead grant remove their connection and publish setup.updated", async () => {
  const ctx = await setup();
  const setupEvents = () => all(ctx.db, "select * from events where type = 'setup.updated'").length;
  const abandoned = await ctx.open();
  const orphan = await ctx.approve((await abandoned.read()).code);
  const live = await ctx.connect();
  run(ctx.db, "update oauth_requests set expires_at = '2000-01-01T00:00:00.000Z'");
  let before = setupEvents();
  ctx.oauth.sweep();
  assert.equal(ctx.revoked(orphan.connection_id), true);
  assert.equal(ctx.revoked(live.connection_id), false);
  assert.equal(setupEvents(), before + 1);
  run(ctx.db, "update oauth_tokens set expires_at = '2000-01-01T00:00:00.000Z' where kind = 'refresh'");
  before = setupEvents();
  ctx.oauth.sweep();
  assert.equal(ctx.revoked(live.connection_id), true);
  assert.equal(setupEvents(), before + 1);
  assert.equal(all(ctx.db, "select * from oauth_tokens").length, 0);
});

test("the waiting cap removes the OAuth request with its pairing", async () => {
  const ctx = await setup();
  const first = await ctx.open();
  run(ctx.db, "delete from pairings");
  assert.equal((await ctx.app.request(`/oauth/requests/${first.id}`, { headers: first.headers })).status, 404);
});

test("label: only the client name is cut; bidi, control characters, parentheses and arrows cannot imitate the hosts", () => {
  const label = connectionLabel("Evil\u202E（claude.ai → claude.ai）\n" + "x".repeat(200), "attacker.example", "localhost");
  assert.ok(label.endsWith("（attacker.example → localhost）"));
  assert.equal([...label].length, 100);
  assert.equal(/[\u202E\n]/.test(label), false);
  assert.equal(label.indexOf("（"), label.lastIndexOf("（"));
  assert.equal(label.indexOf("→"), label.lastIndexOf("→"));
  const host = `${"a".repeat(60)}.example`;
  assert.ok(connectionLabel("Name", host, host).includes(`（${host} → ${host}）`));
});

test("CIMD: client id, document, redirect and address rules", () => {
  for (const bad of ["https://a.test", "https://a.test/", "https://u@a.test/c", "https://a.test/c?x=1", "https://a.test/c#x", "https://a.test/a/../c", "http://a.test/c", `https://a.test/${"c".repeat(2048)}`]) assert.equal(parseClientId(bad, "kb.test"), undefined, bad.slice(0, 40));
  assert.ok(parseClientId(CLIENT_ID, "kb.test"));
  const { token_endpoint_auth_method: _, ...base } = DOC;
  assert.ok(parseClientMetadata(base, CLIENT_ID));
  assert.ok(parseClientMetadata({ ...base, token_endpoint_auth_methods_supported: ["private_key_jwt", "none"], token_endpoint_auth_method: "private_key_jwt" }, CLIENT_ID));
  for (const bad of [{ token_endpoint_auth_methods_supported: ["private_key_jwt"] }, { token_endpoint_auth_methods_supported: ["private_key_jwt"], token_endpoint_auth_method: "none" }, { token_endpoint_auth_method: "client_secret_post" }, { client_secret: "s" }, { client_name: "" }, { redirect_uris: [] }, { client_id: "https://other.test/c" }, { grant_types: ["client_credentials"] }]) {
    assert.equal(parseClientMetadata({ ...base, ...bad }, CLIENT_ID), undefined, JSON.stringify(bad));
  }
  assert.ok(redirectAllowed("http://127.0.0.1:9/cb", ["http://127.0.0.1/cb"]));
  for (const [requested, registered] of [["http://a.test/cb", "http://a.test/cb"], ["app://cb", "app://cb"], ["https://a.test:8/cb", "https://a.test/cb"], ["http://127.0.0.1/other", "http://127.0.0.1/cb"]]) assert.equal(redirectAllowed(requested!, [registered!]), undefined, requested);
  for (const address of ["8.8.8.8", "2606:4700::1111"]) assert.equal(isGlobalAddress(address), true, address);
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2001:db8::1", "2002:7f00:1::"]) assert.equal(isGlobalAddress(address), false, address);
});

test("a document that cannot be fetched or is not accepted shows the error page", async () => {
  const ctx = await setup({ ...DOC, token_endpoint_auth_method: "client_secret_basic" });
  assert.equal((await ctx.authorize()).status, 400);
});

test("the wait page is not framable, in every language form", () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-web-"));
  try {
    writeFileSync(join(dir, "index.html"), '<html lang="ja"><head></head></html>');
    for (const path of ["/oauth/wait", "/en/oauth/wait", "/zh-Hant/oauth/wait"]) assert.equal(webResponse(dir, ISSUER, new URL(path, ISSUER)).headers["content-security-policy"], "frame-ancestors 'none'", path);
    assert.equal(webResponse(dir, ISSUER, new URL("/", ISSUER)).headers["content-security-policy"], undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
