import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { LOCALES, LOCALE_INFO, localePath, splitLocalePath, type Locale } from "./locales.ts";
import descriptions from "./descriptions.json" with { type: "json" };

const attr = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json",
};

/** index.html with the language of the requested address (docs/architecture/web-locales.md). `path` is percent-encoded and unprefixed. */
function localized(html: string, publicUrl: string, locale: Locale, path: string, image: boolean) {
  const url = (l: Locale) => `${publicUrl}${localePath(l, path)}`.replaceAll("&", "&amp;");
  const description = attr(descriptions[locale]);
  const head = [
    `<meta name="description" content="${description}">`,
    `<meta property="og:title" content="Approval Box">`,
    `<meta property="og:description" content="${description}">`,
    // The image is emitted only when the web build has it.
    ...(image ? [`<meta property="og:image" content="${attr(publicUrl)}/og.png">`] : []),
    `<link rel="canonical" href="${url(locale)}">`,
    `<meta property="og:locale" content="${LOCALE_INFO[locale].ogLocale}">`,
    ...LOCALES.map((l) => `<link rel="alternate" hreflang="${l}" href="${url(l)}">`),
    `<link rel="alternate" hreflang="x-default" href="${url("ja")}">`,
  ].join("\n");
  return html.replace('<html lang="ja">', `<html lang="${locale}" dir="ltr">`).replace("</head>", () => `${head}\n</head>`);
}

function sitemap(publicUrl: string) {
  const paths = [...LOCALES.map((l) => localePath(l, "/")), "/terms.html", "/privacy.html", "/support.html"];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map((p) => `<url><loc>${publicUrl}${p}</loc></url>`).join("\n")}\n</urlset>\n`;
}

export type WebResponse = { status: 200 | 301 | 404; headers: Record<string, string>; body: string | Buffer };

/** Web版の配信。APIでないGETは index.html を返し、画面の振り分けはWeb版が行う。 */
export function webResponse(webRoot: string, publicUrl: string, url: URL): WebResponse {
  const redirect = (to: string): WebResponse => ({ status: 301, headers: { location: to + url.search }, body: "" });
  const [, first = ""] = url.pathname.split("/");
  // Leading slashes are collapsed so that the redirect cannot name another host.
  if (first === "ja") return redirect(url.pathname.slice(3).replace(/^\/*/, "/"));
  const { locale, path: encoded } = splitLocalePath(url.pathname);
  if (locale && url.pathname === `/${locale}`) return redirect(`/${locale}/`);
  const path = decodeURIComponent(encoded);
  if (!locale && path === "/sitemap.xml") return { status: 200, headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "no-cache" }, body: sitemap(publicUrl) };
  const file = resolve(webRoot, `.${path}`);
  const inside = file.startsWith(resolve(webRoot) + sep);
  const isFile = (name: string) => existsSync(name) && statSync(name).isFile();
  // /privacy・/support のような公開ページは、同じ名前の .html を返す（ログインもJSも要らない）。
  const page = inside && !extname(file) && isFile(`${file}.html`) ? `${file}.html` : null;
  const target = page ?? (inside && extname(file) && isFile(file) && path !== "/index.html" ? file : null);
  if (target) return { status: 200, headers: { "content-type": types[extname(target)] ?? "application/octet-stream", "cache-control": target.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache" }, body: readFileSync(target) };
  if (extname(path) && path !== "/index.html") return { status: 404, headers: { "content-type": "text/plain; charset=utf-8" }, body: "Not found" };
  // The OAuth wait page must not be framed (docs/architecture/remote-mcp-oauth.md).
  const framing: Record<string, string> = path === "/oauth/wait" ? { "content-security-policy": "frame-ancestors 'none'" } : {};
  return { status: 200, headers: { "content-type": types[".html"]!, "cache-control": "no-cache", ...framing }, body: localized(readFileSync(join(webRoot, "index.html"), "utf8"), publicUrl, locale ?? "ja", encoded, isFile(join(webRoot, "og.png"))) };
}
