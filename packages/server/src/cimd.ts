// Client ID Metadata Documents: the client_id is an https URL that this server fetches (docs/architecture/remote-mcp-oauth.md section 7).
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

export type ClientMetadata = { client_name: string; redirect_uris: string[] };
export type FetchDocument = (url: URL) => Promise<unknown>;

const MAX_BYTES = 5 * 1024;
const TIMEOUT_MS = 5000;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

const special = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) special.addSubnet(net, bits, "ipv4");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special.addSubnet(net, bits, "ipv6");

export function isGlobalAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !special.check(address, "ipv4");
  return family === 6 && global6.check(address, "ipv6") && !special.check(address, "ipv6");
}

/** Resolves once, refuses any non-global address, and connects to the checked address (no rebinding). No redirects. */
export const fetchDocument: FetchDocument = async (url) => {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true })),
  ]);
  if (!addresses.length || !addresses.every((a) => isGlobalAddress(a.address))) throw new Error("address not allowed");
  const { address, family } = addresses[0]!;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      signal, agent: false, headers: { accept: "application/json" },
      lookup: (_host, options, callback) => (options.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
    }, (res) => {
      if (res.statusCode !== 200 || !/^application\/([\w.-]+\+)?json\b/i.test(res.headers["content-type"] ?? "")) { res.destroy(); reject(new Error("not a JSON document")); return; }
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) { res.destroy(); reject(new Error("document too large")); } else parts.push(chunk);
      });
      res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch (error) { reject(error); } });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
};

export function parseClientId(value: string, ownHost: string): URL | undefined {
  if (value.length > 2048 || !value.startsWith("https://") || /[?#]/.test(value) || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(value)) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.username || url.password || url.pathname === "/" || url.host === ownHost) return;
  return url;
}

function redirectUrl(value: string): URL | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.hash || url.username || url.password) return;
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname))) return url;
}

export const isLoopback = (url: URL) => LOOPBACK.has(url.hostname);

/** Exact match; a loopback redirect may use any port. */
export function redirectAllowed(requested: string, registered: string[]): URL | undefined {
  const url = redirectUrl(requested);
  if (!url) return;
  const ok = registered.some((value) => {
    if (value === requested) return true;
    const other = redirectUrl(value);
    return !!other && other.protocol === "http:" && url.protocol === "http:" && other.hostname === url.hostname && other.pathname === url.pathname && other.search === url.search;
  });
  return ok ? url : undefined;
}

export function parseClientMetadata(document: unknown, clientId: string): ClientMetadata | undefined {
  const d = document as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || d.client_id !== clientId || "client_secret" in d || "client_secret_expires_at" in d) return;
  if (typeof d.client_name !== "string" || !d.client_name.trim()) return;
  if (!Array.isArray(d.redirect_uris) || !d.redirect_uris.length || !d.redirect_uris.every((v) => typeof v === "string")) return;
  // The plural list wins; the singular field counts only when the list is absent. This server offers "none" only.
  const plural = d.token_endpoint_auth_methods_supported;
  if (plural !== undefined ? !(Array.isArray(plural) && plural.includes("none")) : (d.token_endpoint_auth_method ?? "none") !== "none") return;
  for (const [field, needed] of [["grant_types", "authorization_code"], ["response_types", "code"]] as const) {
    if (d[field] !== undefined && !(Array.isArray(d[field]) && (d[field] as unknown[]).includes(needed))) return;
  }
  return { client_name: d.client_name, redirect_uris: d.redirect_uris as string[] };
}
