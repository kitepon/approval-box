import { hash } from "./ids.ts";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const schema = `
create table if not exists diagnostics (
 id integer primary key autoincrement,
 event_id text not null unique, received_at text not null, payload text not null,
 payload_hash text not null, fingerprint text not null, severity text not null,
 resolved_at text
);
create index if not exists diagnostics_received on diagnostics(received_at);
create index if not exists diagnostics_fingerprint on diagnostics(fingerprint);
create table if not exists diagnostic_groups (
 fingerprint text primary key, severity text not null, message_template text not null,
 occurrence_count integer not null, first_seen text not null, last_seen text not null,
 status text not null, payload text not null, resolved_at text, resolution_note text
);
create table if not exists diagnostic_receipts (
 event_id text primary key, payload_hash text not null, created_at text not null
);
create table if not exists diagnostic_rate (
 bucket text not null, scope text not null, count integer not null, primary key(bucket,scope)
);

create table if not exists users (
  id text primary key,
  created_at text not null,
  setup_verified_at text,
  retention_days integer not null default 30,
  plan text not null default 'expired',
  plan_expires_at text,
  store text
);
create table if not exists sessions (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  label text,
  created_at text not null,
  expires_at text not null,
  id text,
  client text
);
create table if not exists identities (
  provider text not null,
  subject text not null,
  user_id text not null references users(id) on delete cascade,
  created_at text not null,
  primary key (provider, subject)
);
create table if not exists auth_flows (
  state text primary key,
  provider text not null,
  nonce text not null,
  link_user_id text references users(id) on delete cascade,
  code_challenge text not null,
  created_at text not null,
  expires_at text not null,
  used_at text,
  redirect_uri text
);
create table if not exists login_links (
  code_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  label text,
  created_at text not null,
  expires_at text not null,
  used_at text
);
create table if not exists connections (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  kind text not null,
  label text not null,
  os text,
  clients text not null default '[]',
  token_hash text unique,
  created_at text not null,
  last_seen_at text,
  revoked_at text
);
create table if not exists pairings (
  id text primary key,
  code text not null unique,
  poll_secret_hash text not null,
  device_name text not null,
  os text,
  clients text not null default '[]',
  status text not null,
  user_id text references users(id) on delete cascade,
  connection_id text references connections(id) on delete cascade,
  token text,
  created_at text not null,
  expires_at text not null,
  client text
);
create table if not exists decisions (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  connection_id text,
  route text,
  title text not null,
  norm_title text not null,
  context text not null,
  options text not null,
  recommendation text,
  urgency text not null,
  deadline text,
  client text not null,
  session_label text not null,
  requester text,
  via text not null,
  test integer not null default 0,
  status text not null,
  answer text,
  delivery text,
  delivery_id text,
  delivery_detail text,
  delivery_text text,
  resume_phrase text not null,
  cancel_reason text,
  distinct_reason text,
  amend_count integer not null default 0,
  created_at text not null,
  updated_at text not null,
  version integer not null
);
create index if not exists decisions_user_status on decisions(user_id, status);
create index if not exists decisions_connection on decisions(connection_id, status);
create table if not exists history (
  id integer primary key autoincrement,
  decision_id text not null references decisions(id) on delete cascade,
  at text not null,
  kind text not null,
  by text not null,
  note text,
  fields text
);
create index if not exists history_decision on history(decision_id);
create table if not exists events (
  id integer primary key autoincrement,
  user_id text not null references users(id) on delete cascade,
  type text not null,
  data text not null,
  at text not null
);
create index if not exists events_user on events(user_id, id);
create table if not exists idempotency (
  user_id text not null references users(id) on delete cascade,
  key text not null,
  route text not null,
  status integer not null,
  body text not null,
  created_at text not null,
  sealed_set text,
  primary key (user_id, key)
);
create table if not exists appstore_subscriptions (
  original_transaction_id text primary key,
  user_id text not null references users(id) on delete cascade,
  environment text not null,
  product_id text not null,
  expires_at text,
  revoked integer not null default 0,
  updated_at text not null
);
create table if not exists play_subscriptions (
  purchase_token text primary key,
  user_id text not null references users(id) on delete cascade,
  product_id text not null,
  state text not null,
  expires_at text,
  test integer not null default 0,
  updated_at text not null
);
create index if not exists play_subscriptions_user on play_subscriptions(user_id);
create table if not exists attachments (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  decision_id text not null references decisions(id) on delete cascade,
  name text not null,
  content_type text not null,
  kind text not null,
  size integer not null,
  sha256 text not null,
  idem_key text,
  position integer,
  created_at text not null,
  unique (user_id, idem_key)
);
create index if not exists attachments_decision on attachments(decision_id, position);
create table if not exists request_uploads (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  connection_id text not null references connections(id) on delete cascade,
  name text not null, content_type text not null, kind text not null,
  size integer not null, sha256 text not null, created_at text not null,
  unique(connection_id, sha256, name)
);
create table if not exists request_checks (
  token_hash text primary key,
  connection_id text not null references connections(id) on delete cascade,
  created_at text not null,
  expires_at text not null,
  used_at text
);
create table if not exists setup_checks (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  connection_id text not null,
  client text not null,
  os text,
  status text not null,
  decision_id text,
  code text,
  passed_at text,
  tested_at text,
  failed_step text,
  detail text,
  unique (connection_id, client)
);
`;

const DEVICES = `
create table if not exists devices (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  platform text not null,
  push_key text not null,
  apns_token text,
  apns_env text,
  locale text not null default 'ja',
  fcm_token text,
  web_push_subscription text,
  created_at text not null,
  updated_at text not null,
  keyhole text,
  unique (user_id, push_key)
);
`;

export type Db = DatabaseSync;

export function openDb(file: string): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // 消した行を空きページに文字として残さない（申請の自動削除・アカウント削除・旧いログインの一掃）。
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000; pragma secure_delete = on;");
  db.exec(schema);
  migrate(db);
  // 以前の版が消した行の名残（空きページ）があれば、一度詰め直して消す。WALも空にする。
  if (file !== ":memory:" && (get<{ freelist_count: number }>(db, "pragma freelist_count")?.freelist_count ?? 0) > 0) {
    db.exec("vacuum");
    db.exec("pragma wal_checkpoint(truncate)");
  }
  return db;
}

/**
 * 既にあるDBの形を新しい形へ移す。user_version が版。「無ければ作る」だけでは列の違う古い表が残るため、移す手順はここに足していく。
 * 各手順は、新しいDBにも古いDBにも同じ結果になるように書く。
 */
const MIGRATIONS: ((db: Db) => void)[] = [
  // 1: devices。最初の形（push_key・updated_at が無い）から作り直す。行は宛先ごとの鍵を付けて移す。
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('devices')").map((c) => c.name);
    if (columns.includes("push_key")) return;
    const rows = columns.length ? all<Record<string, string | null>>(db, "select * from devices") : [];
    db.exec("drop table if exists devices");
    db.exec(DEVICES);
    for (const r of rows) {
      const key = r.platform === "ios" ? r.apns_token : r.platform === "android" ? r.fcm_token : r.web_push_subscription;
      if (!key) continue;
      run(db, "insert or ignore into devices (id, user_id, platform, push_key, apns_token, apns_env, fcm_token, web_push_subscription, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        r.id!, r.user_id!, r.platform!, `${r.platform}:${hash(key)}`, r.apns_token ?? null, r.apns_env ?? null, r.fcm_token ?? null, r.web_push_subscription ?? null, r.created_at!, r.created_at!);
    }
  },
  // 2: login_links に code_challenge（アプリへ返す一度きりのコードを、始めたアプリだけが使えるようにする）。
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('login_links')").map((c) => c.name);
    if (!columns.includes("code_challenge")) db.exec("alter table login_links add column code_challenge text");
  },
  // 3: ログイン用のURL・コードの廃止（クオの裁定）。固定のログインURLの表を消し、アプリに結ばれていないコードを捨てる。
  (db) => {
    db.exec("drop table if exists personal_links");
    db.exec("delete from login_links where code_challenge is null");
  },
  // 4: 管理者の調査注記。診断原本・集計・解決状態から独立して保存する。
  (db) => {
    db.exec(`create table if not exists diagnostic_investigations (
      fingerprint text primary key references diagnostic_groups(fingerprint) on delete cascade,
      summary text not null, evidence text not null, updated_at text not null
    )`);
  },
  // 5: 申請画像と回答添付を分離。既存行はすべて回答添付。
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('attachments')").map(c => c.name);
    if (!columns.includes("purpose")) db.exec("alter table attachments add column purpose text not null default 'answer'");
  },
  // 6: 申請者の名前（AIの自己申告）。古いコネクタは送らないので、空を許す。
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('decisions')").map((c) => c.name);
    if (!columns.includes("requester")) db.exec("alter table decisions add column requester text");
  },
  // 7: 削除対象の補助記録を所有者へ結び、保持原本を間引いた後も診断の帰属を残す。
  (db) => {
    const owned: [string, string][] = [
      ["events", "exists(select 1 from users where id=user_id)"],
      ["idempotency", "exists(select 1 from users where id=user_id)"],
      ["pairings", "(user_id is null or exists(select 1 from users where id=user_id)) and (connection_id is null or exists(select 1 from connections where id=connection_id))"],
      ["request_checks", "exists(select 1 from connections where id=connection_id)"],
      ["auth_flows", "link_user_id is null or exists(select 1 from users where id=link_user_id)"],
    ];
    for (const [name, predicate] of owned) {
      // 定義はschema一か所に置く。これらの表を参照する外部キーはない。
      const definition = schema.match(new RegExp(`create table if not exists ${name} \\([\\s\\S]*?\\n\\);`))![0];
      const sequence = get<{ seq: number }>(db, "select seq from sqlite_sequence where name=?", name)?.seq;
      db.exec(`alter table ${name} rename to deletion_legacy_${name}`);
      db.exec(definition);
      // 旧い表には、その後に足した列（auth_flows.redirect_uri など）が無い。旧い表にある列だけを名前で移す。
      const kept = all<{ name: string }>(db, `select name from pragma_table_info('deletion_legacy_${name}')`).map((c) => c.name).join(",");
      db.exec(`insert into ${name} (${kept}) select ${kept} from deletion_legacy_${name} where ${predicate}`);
      db.exec(`drop table deletion_legacy_${name}`);
      if (sequence !== undefined) {
        const updated = run(db, "update sqlite_sequence set seq=max(seq,?) where name=?", sequence, name);
        if (!updated.changes) run(db, "insert into sqlite_sequence(name,seq) values (?,?)", name, sequence);
      }
    }
    db.exec("create index if not exists events_user on events(user_id,id)");
    // 旧callbackの消費済みflowは所有者を復元できない。再利用不能であり、未使用のflowや発行済みアプリコードには影響しない。
    run(db, "delete from auth_flows where link_user_id is null and used_at is not null");
    // 診断の帰属（diagnostic_group_sources）は13で廃止した。ここでは作らない。
    db.exec("delete from diagnostic_rate where scope<>'global' and not exists(select 1 from users where id=scope)");
  },
  // 8: Notification locale is per-device. Legacy registrations retain Japanese.
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('devices')").map(c => c.name);
    if (!columns.includes("locale")) db.exec("alter table devices add column locale text not null default 'ja' check(locale in ('ja','en'))");
  },
  // 9: Extend the per-device locale constraint, preserving IDs, targets and preferences.
  (db) => {
    const definition = get<{ sql: string }>(db, "select sql from sqlite_master where name='devices'")?.sql ?? "";
    if (!/check\s*\(/i.test(definition) || definition.includes("'zh-Hant'")) return;
    db.exec("alter table devices rename to locale_legacy_devices");
    db.exec(DEVICES);
    db.exec(`insert into devices (id,user_id,platform,push_key,apns_token,apns_env,fcm_token,web_push_subscription,created_at,updated_at,locale)
      select id,user_id,platform,push_key,apns_token,apns_env,fcm_token,web_push_subscription,created_at,updated_at,locale from locale_legacy_devices`);
    db.exec("drop table locale_legacy_devices");
  },
  // 10: Bridge配送の追跡。本文と資格は保存せず、元の通話だけを再照会する。
  (db) => {
    db.exec(`create table if not exists bridge_deliveries (
      decision_id text primary key references decisions(id) on delete cascade,
      session_id text not null, seq integer, state text not null,
      detail text, closed integer not null default 0
    )`);
  },
  // 11: BellTeamなど登録クライアントの接続。ペアリングに client（承認で範囲付きsessionを渡す）、sessionに id と client、申請に申請者のBot ID（自己申告・表示用）。
  (db) => {
    const has = (table: string) => all<{ name: string }>(db, `select name from pragma_table_info('${table}')`).map((c) => c.name);
    if (!has("pairings").includes("client")) db.exec("alter table pairings add column client text");
    const sessions = has("sessions");
    if (!sessions.includes("id")) db.exec("alter table sessions add column id text");
    if (!sessions.includes("client")) db.exec("alter table sessions add column client text");
    if (!has("decisions").includes("requester_bot_id")) db.exec("alter table decisions add column requester_bot_id text");
  },
  // 12: ブラウザで始めるログインの戻り先。デスクトップ版のループバックURLを開始時に flow へ保存する（無ければアプリのscheme）。
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('auth_flows')").map((c) => c.name);
    if (!columns.includes("redirect_uri")) db.exec("alter table auth_flows add column redirect_uri text");
  },
  // 13: 利用者の情報をサーバーに置かない（クオの方針 2026-11-19）。使っていないメールを消し、診断から利用者IDを外す。消した値はページにも残さない。
  (db) => {
    const columns = (table: string) => all<{ name: string }>(db, `select name from pragma_table_info('${table}')`).map((c) => c.name);
    const secure = get<{ secure_delete: number }>(db, "pragma secure_delete")?.secure_delete ?? 0;
    db.exec("pragma secure_delete = on");
    if (columns("identities").includes("email")) {
      db.exec("update identities set email = null");
      db.exec("alter table identities drop column email");
    }
    db.exec("drop table if exists diagnostic_group_sources");
    db.exec("delete from diagnostic_rate where scope <> 'global'");
    // 同じ event_id が別の利用者から届いていた時は、新しい方を残す。
    for (const [name, kept, newest] of [["diagnostics", "id,event_id,received_at,payload,payload_hash,fingerprint,severity,resolved_at", "id desc"], ["diagnostic_receipts", "event_id,payload_hash,created_at", "created_at desc"]] as const) {
      if (!columns(name).includes("user_id")) continue;
      const definition = schema.match(new RegExp(`create table if not exists ${name} \\([\\s\\S]*?\\n\\);`))![0];
      db.exec(`alter table ${name} rename to anonymous_legacy_${name}`);
      db.exec(definition);
      db.exec(`insert or ignore into ${name} (${kept}) select ${kept} from anonymous_legacy_${name} order by ${newest}`);
      db.exec(`drop table anonymous_legacy_${name}`);
    }
    db.exec("create index if not exists diagnostics_received on diagnostics(received_at); create index if not exists diagnostics_fingerprint on diagnostics(fingerprint);");
    db.exec(`pragma secure_delete = ${secure}`);
  },
  // 14: 製品の「お試し」を無くす（クオの裁定 2026-11-20）。使えるかはストアの契約（無料期間中を含む）だけで決める。
  (db) => { db.exec("update users set plan = 'expired' where plan = 'trial'"); },
  // 15: Stripeを廃止した（クオの裁定 2026-11-20。契約者は0人）。契約の表を落とす。
  (db) => { db.exec("drop table if exists stripe_subscriptions"); },
  // 16: 共有ライブラリ（login-billing）の置き場 lb_kv。nonce・QRの枠・止めた通行証の印を期限つきで持ち、期限切れは定期の掃除で消す。
  (db) => { db.exec("create table if not exists lb_kv (key text primary key, value text not null, expires_at integer not null)"); },
  // 17: login-billing 0.21.1 keyholes (local-form.md). The library's store (keyholes, used numbers), when each entry was last used (retention),
  // and the keyhole a push token was registered with (dropped when that keyhole is removed). (k_moved, made here by the first build, goes in 18.)
  (db) => {
    db.exec(`create table if not exists keyholes (key text primary key, entry text not null, role text not null check(role in ('parent','child')));
      create index if not exists keyholes_entry on keyholes(entry);
      create table if not exists keyhole_used (id text primary key, until_ms integer not null);
      create table if not exists entries_seen (entry text primary key, last_used_at text not null);`);
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('devices')").map((c) => c.name);
    if (!columns.includes("keyhole")) db.exec("alter table devices add column keyhole text");
  },
  // 18: the server never keeps K beside an entry (login-billing contract 11.3, Mint's review of t03): drop k_moved.
  (db) => { db.exec("drop table if exists k_moved"); },
  // 19: sealed content (e02, storage-lifecycle.md "Sealed content"). Content columns hold lbd1 blobs under the row's sealed_set (the account's data
  // set when sealed; rows keep it when they move between entries). content_state: plain (before sealExisting) -> sealed -> purged (tombstone).
  // decided_at / purge_by (7-day cap) / ai_seen_at / purged_at drive the purge; decision_stored holds the devices' "stored in history" acks;
  // data_sets is the library's DataSetStore (wrapped data keys only).
  (db) => {
    const has = (table: string) => all<{ name: string }>(db, `select name from pragma_table_info('${table}')`).map((c) => c.name);
    const decisions = has("decisions");
    for (const column of ["content_state text not null default 'plain'", "sealed_set text", "decided_at text", "purge_by text", "ai_seen_at text", "purged_at text"]) {
      if (!decisions.includes(column.split(" ")[0]!)) db.exec(`alter table decisions add column ${column}`);
    }
    for (const table of ["attachments", "request_uploads", "idempotency"]) if (!has(table).includes("sealed_set")) db.exec(`alter table ${table} add column sealed_set text`);
    db.exec(`create table if not exists data_sets (key text primary key, value text not null);
      create table if not exists decision_stored (
        decision_id text not null references decisions(id) on delete cascade, device text not null, at text not null, primary key (decision_id, device)
      );
      create index if not exists decisions_content on decisions(content_state, status);`);
  },
  // 20: BugHub evidence starts at each group's current count. Do not infer ordinals for past receipts.
  (db) => {
    db.exec(`
      create table if not exists diagnostic_group_evidence (
        fingerprint text primary key references diagnostic_groups(fingerprint) on delete cascade,
        generation text not null unique,
        base_count integer not null
      );
      create table if not exists diagnostic_counted_receipts (
        fingerprint text not null references diagnostic_group_evidence(fingerprint) on delete cascade,
        ordinal integer not null,
        receipt_id integer not null unique references diagnostics(id) on delete cascade,
        primary key (fingerprint, ordinal)
      );
      insert or ignore into diagnostic_group_evidence (fingerprint,generation,base_count)
        select fingerprint,lower(hex(randomblob(16))),occurrence_count from diagnostic_groups;
    `);
  },
  // 21: s01b drops the retired login-billing 0.22.4 server form and its lb_kv table (refused passes, notBefore, QR slots).
  (db) => {
    db.exec("drop table if exists lb_kv");
  },
  // 22: f32-ab-seal-metadata: seal connections.label/os/clients and sessions.label under the account's data set.
  (db) => {
    const has = (table: string) => all<{ name: string }>(db, `select name from pragma_table_info('${table}')`).map((c) => c.name);
    for (const table of ["connections", "sessions"]) {
      if (!has(table).includes("sealed_set")) db.exec(`alter table ${table} add column sealed_set text`);
    }
  },
  // 23: input_mode "secret" (api.md v0.56): the card kind, and the one-time sealed hand-over table (5 minute TTL; the plaintext is never in decisions).
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('decisions')").map((c) => c.name);
    if (!columns.includes("input_mode")) db.exec("alter table decisions add column input_mode text not null default 'decision'");
    db.exec("create table if not exists secret_handoffs (decision_id text primary key references decisions(id) on delete cascade, ciphertext blob not null, expires_at text not null)");
  },
  // 24: remote MCP OAuth 2.1 (docs/architecture/remote-mcp-oauth.md). Connections that exist now keep opening /mcp with their token; later ones do not.
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('connections')").map((c) => c.name);
    if (!columns.includes("mcp_legacy")) db.exec("alter table connections add column mcp_legacy integer not null default 0; update connections set mcp_legacy = 1");
    db.exec(`create table if not exists oauth_requests (
        id text primary key, pairing_id text not null references pairings(id) on delete cascade, secret_hash text not null,
        client_id text not null, client_name text not null, redirect_uri text not null, code_challenge text not null, state text,
        code_hash text, code_expires_at text, used_at text, grant_id text, expires_at text not null
      );
      create index if not exists oauth_requests_pairing on oauth_requests(pairing_id);
      create index if not exists oauth_requests_code on oauth_requests(code_hash);
      create table if not exists oauth_grants (
        id text primary key, connection_id text not null unique references connections(id) on delete cascade,
        client_id text not null, resource text not null, created_at text not null
      );
      create table if not exists oauth_tokens (
        token_hash text primary key, grant_id text not null references oauth_grants(id) on delete cascade, kind text not null,
        expires_at text not null, used_at text, parent text, spent integer not null default 0
      );
      create index if not exists oauth_tokens_grant on oauth_tokens(grant_id);`);
  },
  // 25: devices.locale takes all 43 locales; POST /v1/devices is the one validation. Rows are copied in rowid order (the newest device decides some text).
  (db) => {
    const definition = get<{ sql: string }>(db, "select sql from sqlite_master where name='devices'")?.sql ?? "";
    if (!/check\s*\(/i.test(definition)) return;
    const columns = "id, user_id, platform, push_key, apns_token, apns_env, locale, fcm_token, web_push_subscription, created_at, updated_at, keyhole";
    db.exec("alter table devices rename to locale_legacy_devices");
    db.exec(DEVICES);
    db.exec(`insert into devices (${columns}) select ${columns} from locale_legacy_devices order by rowid`);
    db.exec("drop table locale_legacy_devices");
  },
  // 26: one delivery per answer (docs/architecture/answer-delivery-once.md): BellTeam's claim, its failure report, and when the connector was handed the answer.
  (db) => {
    const columns = all<{ name: string }>(db, "select name from pragma_table_info('decisions')").map((c) => c.name);
    for (const column of ["carry_claimed_at text", "carry_failed integer not null default 0", "handed_at text"]) {
      if (!columns.includes(column.split(" ")[0]!)) db.exec(`alter table decisions add column ${column}`);
    }
  },
];

function migrate(db: Db) {
  const version = (get<{ user_version: number }>(db, "pragma user_version")?.user_version) ?? 0;
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec("begin immediate");
    try {
      MIGRATIONS[i]!(db);
      db.exec(`pragma user_version = ${i + 1}`);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }
  // 移した後の空きページを本体へ書き戻し、消した値をWALにも残さない。
  if (version < MIGRATIONS.length) db.exec("pragma wal_checkpoint(truncate)");
}

export function get<T>(db: Db, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function all<T>(db: Db, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function run(db: Db, sql: string, ...params: SQLInputValue[]) {
  return db.prepare(sql).run(...params);
}

const depth = new WeakMap<Db, number>();
const committed = new WeakMap<Db, (() => void)[]>();
/** 通知など、外へ見える処理は外側取引のcommit後だけ実行する。 */
export function afterCommit(db: Db, fn: () => void) {
  const pending = committed.get(db);
  if (pending) pending.push(fn); else fn();
}

/** 書き込みの取引。入れ子で呼ばれたら外側の取引に乗る。 */
export function tx<T>(db: Db, fn: () => T): T {
  const level = depth.get(db) ?? 0;
  if (level > 0) {
    depth.set(db, level + 1);
    try { return fn(); } finally { depth.set(db, level); }
  }
  db.exec("begin immediate");
  depth.set(db, 1);
  committed.set(db, []);
  try {
    const result = fn();
    db.exec("commit");
    const hooks = committed.get(db)!;
    committed.delete(db);
    depth.delete(db);
    for (const hook of hooks) { try { hook(); } catch (error) { console.error("Committed event listener failed", error); } }
    return result;
  } catch (error) {
    db.exec("rollback");
    throw error;
  } finally {
    committed.delete(db);
    depth.set(db, 0);
  }
}
