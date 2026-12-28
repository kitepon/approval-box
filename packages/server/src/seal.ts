// Sealed content at rest (docs/architecture/storage-lifecycle.md "Sealed content", e02): every request's content is stored as lbd1 records
// (AES-256-GCM) under a per-account data key, through login-billing 0.28.0 data sets (contract 1.64 section 12.10). The data key is kept only
// wrapped by the master-key window: the auth module (AUTH_MODULE_SOCKET, grant approvalbox-data) or, for development and tests, ABX_DATA_KEY.
// Without a window nothing new is stored: the server answers 503 store_unavailable. Nothing here logs a set, a context or content.
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDataSets, keyWindow, TeamError, type DataSets, type DataSetStore, type KeyWindow } from "login-billing-029/server";
import { brokerWindow } from "login-billing-029/window-broker";
import { APP_ID } from "./keyholes.ts";
import { type Db, all, get, run, tx } from "./db.ts";
import { ApiError } from "./errors.ts";

/** The auth module's grant for this server's data keys. */
export const DATA_KEY_NAME = "approvalbox-data";
const LOCAL_KEY_NAME = "local";
/** An unwrapped data key is used for at most 600 s after load; zeroed on next use / rotate / retire / delete / restart. */
const KEY_CACHE_SECONDS = 600;
const PREFIX = "dset:";
/** Decided content goes once the AI has it and every device stored it, or after this at most (storage-lifecycle.md "Sealed content"). */
export const PURGE_CAP_MS = 7 * 86400_000;
const BATCH = 50;
const UNAVAILABLE = "申請の中身を暗号にする鍵が使えないため、今は受け付けられません。時間を置いて試してください。";

/** Operational server retry markers in delivery_detail stay plaintext so SQL queries can claim/retry them; connector/bridge error text is sealed. */
export const isOperationalDeliveryDetail = (value: unknown): boolean =>
  typeof value === "string" && (value === "sending" || value.startsWith("retry_at:"));

/** Every table whose rows carry sealed values, with its sealed columns. history.note follows its decision's set. */
export const SEALED_COLUMNS: Record<string, string[]> = {
  decisions: ["title", "context", "options", "recommendation", "answer", "delivery_text", "cancel_reason", "distinct_reason", "session_label", "requester", "requester_bot_id", "client", "delivery_detail"],
  attachments: ["name"],
  request_uploads: ["name"],
  idempotency: ["body"],
  connections: ["label", "os", "clients"],
  sessions: ["label"],
};

/** The library's DataSetStore on SQLite: one row per key (JSON), and write() in one transaction. */
export class SqliteDataSetStore implements DataSetStore {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }
  record(key: string) {
    const value = get<{ value: string }>(this.db, "select value from data_sets where key = ?", key)?.value;
    return value === undefined ? undefined : JSON.parse(value) as unknown;
  }
  records(prefix: string) {
    return all<{ key: string; value: string }>(this.db, "select key, value from data_sets where substr(key, 1, ?) = ? order by key", prefix.length, prefix)
      .map((r) => [r.key, JSON.parse(r.value)] as [string, unknown]);
  }
  write(ops: { set: unknown[]; delete: string[]; put?: [string, unknown][]; remove?: string[] }) {
    // Data sets never write keyholes (datasets.js passes them empty).
    if (ops.set.length) throw new Error("data_sets: keyhole ops are not stored here");
    tx(this.db, () => {
      for (const key of [...ops.delete, ...(ops.remove ?? [])]) run(this.db, "delete from data_sets where key = ?", key);
      for (const [key, value] of ops.put ?? []) run(this.db, "insert into data_sets (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(value));
    });
  }
}

type SetRecord = { set: string; dk: { current: number; items: { n: number }[] } };

const isSealed = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
const MAGIC = [0x6c, 0x62, 0x64, 0x31]; // "lbd1"
export const looksSealed = (bytes: Uint8Array) => bytes.length >= 36 && MAGIC.every((b, i) => bytes[i] === b);

const windowDown = (error: unknown): boolean =>
  error instanceof TeamError && (error.code === "window_unavailable" || error.code === "window_denied" || error.code === "token_unavailable");

let lastUnavailableLog = 0;
/** The window failed (module down, key missing): 503. Anything else from the library is a broken record: logged as its code only, 500. */
function mapped(error: unknown): never {
  if (error instanceof TeamError) {
    if (windowDown(error)) {
      // one line per 10 s at most, so a 503 always leaves its reason (b02: a 503 window left no trace)
      if (Date.now() - lastUnavailableLog > 10_000) { lastUnavailableLog = Date.now(); console.error(`approval-box-server: sealed_content_unavailable ${error.code}`); }
      throw new ApiError("store_unavailable", UNAVAILABLE);
    }
    console.error(`approval-box-server: sealed_content_failed ${error.code}`);
    throw new ApiError("internal", "サーバーで問題が起きました。時間を置いて試してください。");
  }
  throw error;
}

export class Vault {
  private readonly db: Db;
  private readonly sets: DataSets | undefined;
  /** Why there is no window (setting names only), or undefined when ready. */
  readonly problem: string | undefined;

  constructor(db: Db, window?: KeyWindow, problem?: string) {
    this.db = db;
    this.sets = window ? createDataSets({ appId: APP_ID, store: new SqliteDataSetStore(db), window, rotateDays: 30, keyCacheSeconds: KEY_CACHE_SECONDS }) : undefined;
    this.problem = window ? undefined : problem ?? "no window";
  }

  get ready() { return !!this.sets; }

  /** Refuses (503) when nothing can be sealed. */
  assertReady(): DataSets {
    if (!this.sets) throw new ApiError("store_unavailable", UNAVAILABLE);
    return this.sets;
  }

  /** One key load per set at a time: the library loads the data key once per call on a cold cache, so N parallel opens of one set made N module unwraps (b02: ~90 a second in production). Later calls wait for the first and then hit the 600 s cache; a window failure fails all of them at once. */
  private readonly loading = new Map<string, Promise<void>>();
  private async warm(sets: DataSets, set: string) {
    let p = this.loading.get(set);
    if (!p) {
      // Any other failure (unknown set: the first seal) surfaces on the real call.
      p = sets.withDataKey(set, async () => {}).then(() => {}, (error) => { if (windowDown(error)) throw error; }).finally(() => this.loading.delete(set));
      this.loading.set(set, p);
    }
    await p.catch(mapped);
  }

  async sealBytes(set: string, context: string, plain: Uint8Array): Promise<Uint8Array> {
    const sets = this.assertReady();
    await this.warm(sets, set);
    return sets.seal(set, context, plain).catch(mapped);
  }

  async seal(set: string, context: string, text: string): Promise<Uint8Array>;
  async seal(set: string, context: string, text: string | null): Promise<Uint8Array | null>;
  async seal(set: string, context: string, text: string | null) {
    return text === null ? null : this.sealBytes(set, context, new TextEncoder().encode(text));
  }

  async openBytes(set: string, context: string, record: Uint8Array): Promise<Uint8Array> {
    const sets = this.assertReady();
    await this.warm(sets, set);
    return sets.open(set, context, record).catch(mapped);
  }

  /** A sealed value is opened; text is a row from before the migration (or a server without a window) and is returned as it is. */
  async open(set: string, context: string, value: unknown): Promise<string | null> {
    if (value === null || value === undefined) return null;
    if (!isSealed(value)) return String(value);
    return new TextDecoder().decode(await this.openBytes(set, context, value));
  }

  /** Deletes the data keys of sets that no row references and that are no account (account deletion; rows moved between entries keep theirs). */
  async forget(candidates: Iterable<string>) {
    if (!this.sets) return 0;
    let forgotten = 0;
    for (const set of new Set(candidates)) {
      if (!get(this.db, "select 1 from data_sets where key = ?", PREFIX + set) || referenced(this.db, set)) continue;
      await this.sets.deleteSet(set).catch(mapped);
      forgotten++;
    }
    return forgotten;
  }

  /**
   * Hourly: rotates data keys past 30 days, reseals what is still under an older key (an open or held request can stay for long; every write
   * also reseals its whole row), retires an old key once nothing uses it, and forgets sets of deleted accounts.
   */
  async sweep(attachmentsDir?: string) {
    if (!this.sets) return { rotated: 0, resealed: 0, retired: 0, forgotten: 0 };
    const { rotated } = await this.sets.sweep().catch(mapped);
    let resealed = 0, retired = 0;
    const records = new SqliteDataSetStore(this.db).records(PREFIX) as [string, SetRecord][];
    for (const [, record] of records) {
      for (const item of record.dk.items) {
        if (item.n === record.dk.current) continue;
        resealed += await this.resealUnder(record.set, item.n, attachmentsDir);
        if (usesKey(this.db, record.set, item.n, attachmentsDir)) continue; // a write raced the reseal: next hour
        await this.sets.retire(record.set, item.n).catch(mapped);
        retired++;
      }
    }
    const forgotten = await this.forget(records.map(([, r]) => r.set));
    return { rotated, resealed, retired, forgotten };
  }

  /** Reseals the set's records still under key n with the current key. A row changed meanwhile is left (its write resealed it). */
  private async resealUnder(set: string, n: number, attachmentsDir?: string) {
    const sets = this.assertReady();
    const header = keyHeader(n);
    const sources: { table: string; column: string; context: string; owner: string }[] = [
      ...SEALED_COLUMNS.decisions!.map((column) => ({ table: "decisions", column, context: `id || '|${column}'`, owner: "sealed_set" })),
      ...["attachments", "request_uploads"].map((table) => ({ table, column: "name", context: "id || '|name'", owner: "sealed_set" })),
      { table: "idempotency", column: "body", context: "'idempotency|' || key", owner: "sealed_set" },
      { table: "history", column: "note", context: "decision_id || '|note'", owner: "(select sealed_set from decisions where decisions.id = history.decision_id)" },
      ...SEALED_COLUMNS.connections!.map((column) => ({ table: "connections", column, context: `'conn|' || id || '|${column}'`, owner: "sealed_set" })),
      { table: "sessions", column: "label", context: "'sess|' || token_hash || '|label'", owner: "sealed_set" },
    ];
    let count = 0;
    for (const { table, column, context, owner } of sources) {
      const rows = all<{ rid: number; ctx: string; value: Uint8Array }>(this.db,
        `select rowid rid, ${context} ctx, ${column} value from ${table} where ${owner} = ? and typeof(${column}) = 'blob' and hex(substr(${column}, 5, 4)) = ?`, set, header);
      for (const row of rows) {
        const fresh = await sets.reseal(set, row.ctx, row.value).catch(mapped);
        count += Number(run(this.db, `update ${table} set ${column} = ? where rowid = ? and ${column} = ?`, fresh, row.rid, row.value).changes);
      }
    }
    if (attachmentsDir) {
      for (const { id } of all<{ id: string }>(this.db, "select id from attachments where sealed_set = ? union select id from request_uploads where sealed_set = ?", set, set)) {
        const file = join(attachmentsDir, id);
        const head = readHead(file);
        if (!head || !looksSealed(head) || Buffer.from(head.subarray(4, 8)).toString("hex").toUpperCase() !== header) continue;
        writeFileSync(`${file}.part`, await sets.reseal(set, `${id}|file`, readFileSync(file)).catch(mapped), { mode: 0o600 });
        renameSync(`${file}.part`, file);
        count++;
      }
    }
    return count;
  }
}

const keyHeader = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");

/** Whether any row is sealed under the set, or the set is an account (users.id). */
function referenced(db: Db, set: string) {
  if (get(db, "select 1 from users where id = ?", set)) return true;
  return Object.keys(SEALED_COLUMNS).some((table) => !!get(db, `select 1 from ${table} where sealed_set = ? limit 1`, set));
}

/** Whether a record of the set is still sealed under data key n (the lbd1 header carries n, big-endian, after the magic). */
function usesKey(db: Db, set: string, n: number, attachmentsDir?: string) {
  const header = keyHeader(n);
  for (const [table, columns] of Object.entries(SEALED_COLUMNS)) {
    const where = columns.map((c) => `(typeof(${c}) = 'blob' and hex(substr(${c}, 5, 4)) = ?)`).join(" or ");
    if (get(db, `select 1 from ${table} where sealed_set = ? and (${where}) limit 1`, set, ...columns.map(() => header))) return true;
  }
  if (get(db, "select 1 from history h join decisions d on d.id = h.decision_id where d.sealed_set = ? and typeof(h.note) = 'blob' and hex(substr(h.note, 5, 4)) = ? limit 1", set, header)) return true;
  if (!attachmentsDir) return false;
  for (const { id } of all<{ id: string }>(db, "select id from attachments where sealed_set = ? union select id from request_uploads where sealed_set = ?", set, set)) {
    const head = readHead(join(attachmentsDir, id));
    if (head && looksSealed(head) && Buffer.from(head.subarray(4, 8)).toString("hex").toUpperCase() === header) return true;
  }
  return false;
}

function readHead(file: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(36);
    const n = readSync(fd, head, 0, 36, 0);
    return head.subarray(0, n);
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Seals every row still in plaintext, in place (at start, before serving). One transaction per batch, and a row is replaced only while it is
 * still the row that was read, so each row is either plain or sealed, never neither. Resumable: the next start continues with what is left;
 * an attachment file already sealed (a stop between its rename and its row) is recognized by opening it. Already-decided requests are not
 * purged at once: their 7-day cap counts from now, so the updated apps can store them first. Returns how many rows were sealed per table.
 */
export async function sealExisting(db: Db, attachmentsDir: string | undefined, at = Date.now()) {
  const vault = vaultOf(db);
  vault.assertReady();
  const counts = { decisions: 0, decisions_meta: 0, tombstones: 0, attachments: 0, request_uploads: 0, idempotency: 0, connections: 0, sessions: 0, revoked_connections: 0 };
  const stamp = new Date(at).toISOString();
  const cap = new Date(at + PURGE_CAP_MS).toISOString();
  const columns = SEALED_COLUMNS.decisions!;
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const sealDecisionCol = (set: string, id: string, test: number, c: string, val: unknown) => {
    if (c === "client" && test) return Promise.resolve(text(val));
    if (c === "delivery_detail" && isOperationalDeliveryDetail(val)) return Promise.resolve(text(val));
    if (val instanceof Uint8Array) return Promise.resolve(val);
    return vault.seal(set, `${id}|${c}`, text(val));
  };
  for (;;) {
    const rows = all<Record<string, unknown> & { id: string; user_id: string; version: number; test: number }>(db, "select * from decisions where content_state = 'plain' order by id limit ?", BATCH);
    if (!rows.length) break;
    const prepared = await Promise.all(rows.map(async (row) => ({
      row,
      sealed: await Promise.all(columns.map((c) => sealDecisionCol(row.user_id, row.id, row.test, c, row[c]))),
      notes: await Promise.all(all<{ id: number; note: string }>(db, "select id, note from history where decision_id = ? and typeof(note) = 'text'", row.id)
        .map(async (h) => ({ ...h, sealed: await vault.seal(row.user_id, `${row.id}|note`, h.note) }))),
    })));
    const done = tx(db, () => {
      let n = 0;
      for (const { row, sealed, notes } of prepared) {
        const changed = run(db, `update decisions set ${columns.map((c) => `${c} = ?`).join(", ")}, norm_title = '', content_state = 'sealed', sealed_set = user_id,
            decided_at = case when status in ('answered','cancelled') then coalesce(decided_at,
              (select max(at) from history where decision_id = decisions.id and kind in ('answered','cancelled')), updated_at) else decided_at end,
            purge_by = case when status in ('answered','cancelled') then ? else purge_by end,
            ai_seen_at = case when status = 'cancelled' or delivery in ('delivered','fetched') then coalesce(ai_seen_at, ?) else ai_seen_at end
            where id = ? and content_state = 'plain' and version = ?`, ...sealed, cap, stamp, row.id, row.version).changes;
        if (!changed) continue;
        for (const h of notes) run(db, "update history set note = ? where id = ? and note = ?", h.sealed, h.id, h.note);
        n++;
      }
      return n;
    });
    if (!done) throw new Error("sealExisting: no progress on decisions");
    counts.decisions += done;
  }
  // f32-ab-seal-metadata: seal metadata columns on already-sealed decisions still holding plaintext text.
  const metaCols = ["session_label", "requester", "requester_bot_id", "client", "delivery_detail"] as const;
  for (;;) {
    const rows = all<Record<string, unknown> & { id: string; user_id: string; sealed_set: string | null; version: number; test: number }>(db,
      `select * from decisions where content_state = 'sealed' and (
        typeof(session_label) = 'text' or typeof(requester) = 'text' or typeof(requester_bot_id) = 'text'
        or (test = 0 and typeof(client) = 'text')
        or (typeof(delivery_detail) = 'text' and delivery_detail <> 'sending' and delivery_detail not like 'retry_at:%')
      ) order by id limit ?`, BATCH);
    if (!rows.length) break;
    const prepared = await Promise.all(rows.map(async (row) => {
      const set = row.sealed_set ?? row.user_id;
      return { row, sealed: await Promise.all(metaCols.map((c) => sealDecisionCol(set, row.id, row.test, c, row[c]))) };
    }));
    const done = tx(db, () => {
      let n = 0;
      for (const { row, sealed } of prepared) {
        n += Number(run(db, `update decisions set ${metaCols.map((c) => `${c} = ?`).join(", ")} where id = ? and content_state = 'sealed' and version = ?`,
          ...sealed, row.id, row.version).changes);
      }
      return n;
    });
    if (!done) throw new Error("sealExisting: no progress on decisions metadata");
    counts.decisions_meta += done;
  }
  // f32-ab-seal-metadata: scrub already-purged tombstones and remove their history and finished bridge_deliveries rows.
  counts.tombstones = tx(db, () => {
    const c1 = Number(run(db, `update decisions set session_label = '', requester = null, requester_bot_id = null, client = '', route = null, delivery_detail = null
      where content_state = 'purged' and (session_label <> '' or requester is not null or requester_bot_id is not null or client <> '' or route is not null or delivery_detail is not null)`).changes);
    const c2 = Number(run(db, "delete from history where decision_id in (select id from decisions where content_state = 'purged')").changes);
    const c3 = Number(run(db, "delete from bridge_deliveries where state <> 'pending' and decision_id in (select id from decisions where content_state = 'purged')").changes);
    return c1 + c2 + c3;
  });
  for (const table of ["attachments", "request_uploads"] as const) {
    for (;;) {
      const rows = all<{ id: string; user_id: string; name: string }>(db, `select id, user_id, name from ${table} where sealed_set is null order by id limit ?`, BATCH);
      if (!rows.length) break;
      const prepared: { id: string; user_id: string; name: string; sealedName: Uint8Array }[] = [];
      for (const row of rows) {
        // The file first (a sealed file under a plain row is recognized next time), then the row.
        const file = attachmentsDir ? join(attachmentsDir, row.id) : undefined;
        if (file && existsSync(file)) {
          const bytes = readFileSync(file);
          const sealedAlready = looksSealed(bytes) && await vault.openBytes(row.user_id, `${row.id}|file`, bytes).then(() => true, () => false);
          if (!sealedAlready) {
            writeFileSync(`${file}.part`, await vault.sealBytes(row.user_id, `${row.id}|file`, bytes), { mode: 0o600 });
            renameSync(`${file}.part`, file);
          }
        }
        prepared.push({ ...row, sealedName: await vault.seal(row.user_id, `${row.id}|name`, String(row.name)) });
      }
      const done = tx(db, () => prepared.reduce((n, r) => n + Number(run(db, `update ${table} set name = ?, sealed_set = user_id where id = ? and sealed_set is null`, r.sealedName, r.id).changes), 0));
      if (!done) throw new Error(`sealExisting: no progress on ${table}`);
      counts[table] += done;
    }
  }
  for (;;) {
    const rows = all<{ user_id: string; key: string; body: string }>(db, "select user_id, key, body from idempotency where sealed_set is null limit ?", BATCH);
    if (!rows.length) break;
    const prepared = await Promise.all(rows.map(async (r) => ({ ...r, sealed: await vault.seal(r.user_id, `idempotency|${r.key}`, String(r.body)) })));
    const done = tx(db, () => prepared.reduce((n, r) => n + Number(run(db, "update idempotency set body = ?, sealed_set = user_id where user_id = ? and key = ? and sealed_set is null", r.sealed, r.user_id, r.key).changes), 0));
    if (!done) throw new Error("sealExisting: no progress on idempotency");
    counts.idempotency += done;
  }
  // f32-ab-seal-metadata: delete already-revoked connections with no undecided decisions, then seal remaining connections and sessions.
  counts.revoked_connections = tx(db, () => {
    const ids = all<{ id: string }>(db,
      `select id from connections c where revoked_at is not null
       and not exists (select 1 from decisions d where d.connection_id = c.id and d.status in ('pending','held'))`).map((r) => r.id);
    for (const id of ids) {
      run(db, "delete from setup_checks where connection_id = ?", id);
      run(db, "delete from connections where id = ?", id);
    }
    return ids.length;
  });
  for (;;) {
    const rows = all<{ id: string; user_id: string; label: string | Uint8Array; os: string | Uint8Array | null; clients: string | Uint8Array }>(db,
      "select id, user_id, label, os, clients from connections where sealed_set is null order by id limit ?", BATCH);
    if (!rows.length) break;
    const prepared = await Promise.all(rows.map(async (r) => ({
      id: r.id,
      label: r.label instanceof Uint8Array ? r.label : await vault.seal(r.user_id, `conn|${r.id}|label`, String(r.label)),
      os: r.os === null ? null : r.os instanceof Uint8Array ? r.os : await vault.seal(r.user_id, `conn|${r.id}|os`, String(r.os)),
      clients: r.clients instanceof Uint8Array ? r.clients : await vault.seal(r.user_id, `conn|${r.id}|clients`, String(r.clients)),
    })));
    const done = tx(db, () => prepared.reduce((n, r) => n + Number(run(db,
      "update connections set label = ?, os = ?, clients = ?, sealed_set = user_id where id = ? and sealed_set is null", r.label, r.os, r.clients, r.id).changes), 0));
    if (!done) throw new Error("sealExisting: no progress on connections");
    counts.connections += done;
  }
  for (;;) {
    const rows = all<{ token_hash: string; user_id: string; label: string | Uint8Array | null }>(db,
      "select token_hash, user_id, label from sessions where sealed_set is null and label is not null order by token_hash limit ?", BATCH);
    if (!rows.length) break;
    const prepared = await Promise.all(rows.map(async (r) => ({
      token_hash: r.token_hash,
      label: r.label instanceof Uint8Array ? r.label : await vault.seal(r.user_id, `sess|${r.token_hash}|label`, String(r.label)),
    })));
    const done = tx(db, () => prepared.reduce((n, r) => n + Number(run(db,
      "update sessions set label = ?, sealed_set = user_id where token_hash = ? and sealed_set is null", r.label, r.token_hash).changes), 0));
    if (!done) throw new Error("sealExisting: no progress on sessions");
    counts.sessions += done;
  }
  // The plaintext must not stay in free pages or the WAL (secure_delete zeroes freed cells; vacuum and the checkpoint rewrite the rest).
  if (Object.values(counts).some(Boolean)) {
    db.exec("vacuum");
    db.exec("pragma wal_checkpoint(truncate)");
  }
  return counts;
}

/** The window from the environment: the auth module when AUTH_MODULE_SOCKET is set, else ABX_DATA_KEY(_FILE) (base64, 32 bytes). */
/** At most MODULE_PARALLEL module calls at once; the rest wait their turn. The relay refuses some calls past ~40 at once (measured 11/28: 16 all granted, 40 one refused), and the start-up migration asks for hundreds. */
export const MODULE_PARALLEL = 8;
export function limitWindow(window: KeyWindow, max = MODULE_PARALLEL): KeyWindow {
  let active = 0;
  const waiting: (() => void)[] = [];
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  };
  return {
    current: () => window.current(),
    wrap: (name, data, aad) => run(() => window.wrap(name, data, aad)),
    unwrap: (name, blob, aad) => run(() => window.unwrap(name, blob, aad)),
  };
}

export function vaultFromEnv(db: Db, env: Record<string, string | undefined>): Vault {
  const socket = env.AUTH_MODULE_SOCKET?.trim();
  if (socket) return new Vault(db, limitWindow(brokerWindow({ socket, name: DATA_KEY_NAME, timeoutMs: 10_000 })));
  const file = env.ABX_DATA_KEY_FILE?.trim();
  let raw = env.ABX_DATA_KEY?.trim() ?? "";
  if (file) {
    try { raw = readFileSync(file, "utf8").trim(); } catch { return new Vault(db, undefined, "ABX_DATA_KEY_FILE is not readable"); }
  }
  if (!raw) return new Vault(db, undefined, "neither AUTH_MODULE_SOCKET nor ABX_DATA_KEY is set");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) return new Vault(db, undefined, "ABX_DATA_KEY is not 32 bytes of base64");
  return new Vault(db, keyWindow({ keys: { [LOCAL_KEY_NAME]: new Uint8Array(key) }, current: LOCAL_KEY_NAME }));
}

const vaults = new WeakMap<Db, Vault>();
/** The vault of this database: the one attached, or the one the environment configures (made once). */
export function vaultOf(db: Db): Vault {
  let vault = vaults.get(db);
  if (!vault) { vault = vaultFromEnv(db, process.env); vaults.set(db, vault); }
  return vault;
}
export function attachVault(db: Db, vault: Vault) { vaults.set(db, vault); }
