#!/usr/bin/env node
// ローカル開発用のサーバー（127.0.0.1 だけ）。`npm run dev:server`。
// 鍵穴（login-billing-029）だけで動く。PUBLIC_URL がループバックでなければ起動しない。
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { Accounts } from "./accounts.ts";
import { openDb } from "./db.ts";
import { attachVault, sealExisting, vaultFromEnv } from "./seal.ts";
import { Decisions } from "./decisions.ts";
import { EventHub } from "./events.ts";
import { createApp } from "./http.ts";
import { createPeerChannel } from "./pc.ts";
import { createAppKeyholes, createEntries } from "./keyholes.ts";

export const DEV_BUNDLE = "dev.kitepon.approvalbox";
export const DEV_GOOGLE_CLIENT = "dev-google-client.apps.googleusercontent.com";

/** ループバックの URL だけを通す（127.0.0.0/8、::1、localhost）。それ以外は投げる。 */
export function assertLoopback(publicUrl: string): URL {
  let url: URL;
  try { url = new URL(publicUrl); } catch { throw new Error(`PUBLIC_URL is not a URL: ${publicUrl}`); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || !(host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host))) {
    throw new Error(`the dev server runs only on a loopback http URL (got ${publicUrl}); it must never be deployed`);
  }
  return url;
}

/** pcOffer false = production's PC_OFFER=off: no /pc/v1 and peer_channel false, so clients take their /v1 path. */
export type DevServerOptions = { port?: number; publicUrl?: string; dataDir?: string; pcOffer?: boolean; log?: (line: string) => void };

export async function startDevServer(o: DevServerOptions = {}) {
  const port = o.port ?? 8788;
  const publicUrl = (o.publicUrl ?? `http://127.0.0.1:${port}`).replace(/\/$/, "");
  assertLoopback(publicUrl);
  const log = o.log ?? ((line: string) => console.log(`approval-box-dev: ${line}`));
  const dataDir = resolve(o.dataDir ?? ".dev-data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keysFile = join(dataDir, "dev-keys.json");
  const keys = existsSync(keysFile) ? JSON.parse(readFileSync(keysFile, "utf8")) as { data?: string } : {};
  if (!keys.data) { keys.data = randomBytes(32).toString("base64"); writeFileSync(keysFile, JSON.stringify(keys), { mode: 0o600 }); }

  const db = openDb(join(dataDir, "approval-box.db"));
  attachVault(db, vaultFromEnv(db, { ABX_DATA_KEY: keys.data }));
  await sealExisting(db, undefined);
  const events = new EventHub(db);
  const accounts = new Accounts(db, events, "off");
  const decisions = new Decisions(db, events);
  let peerChannel: ReturnType<typeof createPeerChannel> | undefined;
  const entries = createEntries({ db, accounts, peerChannel: () => peerChannel?.part });
  const keyholes = createAppKeyholes({ db, origin: publicUrl, entries });
  peerChannel = o.pcOffer === false ? undefined
    : createPeerChannel({ accounts, publicUrl, mirrorPath: join(dataDir, "pc-mirror.db"), wake: (_k, alert) => log(`wake alert=${alert ? 1 : 0} (not sent: dev server)`), keyholes });
  const app = createApp({ db, accounts, decisions, events, publicUrl, keyholes, ...(peerChannel ? { peerChannel: peerChannel.part } : {}), appleAudiences: [DEV_BUNDLE], googleAudiences: [DEV_GOOGLE_CLIENT] });

  const server = await new Promise<ReturnType<typeof serve>>((ok) => {
    const s = serve({ fetch: app.fetch, port, hostname: "127.0.0.1", ...(peerChannel ? { createServer: peerChannel.createServer } : {}) }, () => ok(s));
  });
  const actualPort = (server.address() as { port: number }).port;
  log(`listening on http://127.0.0.1:${actualPort} (keyholes; peer_channel ${peerChannel ? "on" : "off"}; data ${dataDir})`);
  const close = () => new Promise<void>((ok) => { peerChannel?.part.close(); server.close(() => { try { db.close(); } catch { /* already closed */ } ok(); }); });
  return { server, port: actualPort, url: `http://127.0.0.1:${actualPort}`, db, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8788);
  const pcOffer = process.env.PC_OFFER?.trim() !== "off";
  const s = await startDevServer({ port, ...(process.env.PUBLIC_URL ? { publicUrl: process.env.PUBLIC_URL } : {}), ...(process.env.APPROVAL_BOX_DATA ? { dataDir: process.env.APPROVAL_BOX_DATA } : {}), pcOffer });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { void s.close().then(() => process.exit(0)); });
}
