import { locale, localeReady, t, useLocale } from "./i18n.ts";
import { LOCALE_INFO, splitLocalePath, localePath } from "../../server/src/locales.ts";
import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { setUnauthorizedHandler, subscribeEvents } from "./api";
import { setSignOutHandler } from "./account";
import { browserDevice, setAccount } from "./device.ts";
import { AlertHost } from "./dialog";
import { linkProps, navigate, useLocation, withPrefix } from "./router";
import { bump, localHistory, useOpen } from "./store";
import { Connections, Pair } from "./pages/Connections";
import { DecisionView } from "./pages/DecisionView";
import { History } from "./pages/History";
import { Inbox } from "./pages/Inbox";
import { Plan } from "./pages/Plan";
import { Settings } from "./pages/Settings";
import { Login } from "./login";
import { OAuthWait } from "./pages/OAuthWait";
import "./style.css";

function pageTitle(path: string, auth: "boot" | "in" | "out"): string {
  if (auth === "out") return t("ログイン");
  if (path.startsWith("/d/")) return t("相談");
  if (path === "/history") return t("履歴");
  if (path === "/connections" || path === "/pair") return t("接続");
  if (path === "/plan") return t("契約");
  if (path === "/settings") return t("設定");
  return t("受信");
}

/** S2 メニュー: 受信・履歴・接続・設定。強調は今いる所で決め、履歴から開いた相談は「履歴」を強調する。 */
function Nav({ path, from }: { path: string; from?: "history" }) {
  const open = useOpen();
  const count = open.data?.filter((d) => d.status === "pending").length ?? 0;
  const currentTitle = pageTitle(path, "in");
  useEffect(() => {
    const prefix = count ? `(${count}) ` : "";
    document.title = `${prefix}${currentTitle} — Approval Box`;
  }, [count, currentTitle]);
  const item = (href: string, label: string, active: boolean, badge?: number) => (
    <a class={`nav-item ${active ? "active" : ""}`} {...linkProps(href)}>{label}{badge ? <span class="count">{badge}</span> : null}</a>
  );
  const decision = path.startsWith("/d/");
  return (
    <nav class="nav">
      {item("/", t("受信"), path === "/" || (decision && from !== "history"), count)}
      {item("/history", t("履歴"), path === "/history" || (decision && from === "history"))}
      {item("/connections", t("接続"), path === "/connections" || path === "/pair")}
      {item("/settings", t("設定"), path === "/settings" || path === "/plan")}
    </nav>
  );
}

function App() {
  useLocale();
  const lang = locale();
  // boot: この端末の鍵が、アカウントに入れられているか（keys/me）を確かめるまで。
  const [auth, setAuth] = useState<"boot" | "in" | "out">("boot");
  // S1b: ログイン済みの端末が401で出された時の理由（鍵穴のコード）。使う人が自分でログアウトした時は null。
  const [reason, setReason] = useState<string | null>(null);
  // 契約が無くて流れ（SSE）を止めた時。画面に戻ってきた時に張り直す。
  const [streamStopped, setStreamStopped] = useState(false);
  const authRef = useRef(auth);
  authRef.current = auth;
  const { path, query, state } = useLocation();
  // The server stamps these on the first response; keep them right while the app moves.
  useEffect(() => {
    document.documentElement.lang = lang;
    document.querySelector('meta[property="og:locale"]')?.setAttribute("content", LOCALE_INFO[lang].ogLocale);
    for (const meta of ['meta[name="description"]', 'meta[property="og:description"]']) document.querySelector(meta)?.setAttribute("content", t("AIの相談に、スマホやPCから答えます。"));
    const { locale: prefix } = splitLocalePath(window.location.pathname);
    document.querySelector('link[rel="canonical"]')?.setAttribute("href", location.origin + localePath(prefix ?? "ja", path));
  }, [lang, path]);
  useEffect(() => {
    if (auth === "out") document.title = `${pageTitle(path, "out")} — Approval Box`;
  }, [auth, path, lang]);
  useEffect(() => setUnauthorizedHandler((code) => {
    if (authRef.current === "in") setReason(code ?? "");
    authRef.current = "out";
    setAccount(undefined);
    setAuth("out");
  }), []);
  useEffect(() => setSignOutHandler(() => { setReason(null); setAuth("out"); navigate("/"); }), []);
  useEffect(() => {
    (async () => {
      if (!(await browserDevice().pub().catch(() => undefined))) return setAuth("out");
      try {
        const who = await browserDevice().me();
        setAccount(who);
        setAuth(who ? "in" : "out");
      } catch (error) {
        setReason((error as { code?: string }).code ?? "");
        setAuth("out");
      }
    })();
  }, []);
  useEffect(() => {
    if (auth !== "in" || streamStopped) return;
    return subscribeEvents(
      (type, data) => { void localHistory.onEvent(type, data).then((changed) => { if (changed !== "none") bump(changed === "local" ? "local" : "all"); }, () => bump()); },
      () => setStreamStopped(true),
      () => { localHistory.invalidate(); bump(); },
    );
  }, [auth, streamStopped]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") { setStreamStopped(false); localHistory.invalidate(); bump(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  if (path === "/login") { history.replaceState(null, "", withPrefix("/")); } // 廃止したログインのURL（ブックマーク）で来た時
  if (auth === "boot") return <main class="shell" />;
  if (auth === "out") return <main class="shell"><Login reason={reason} onLogin={(who) => { setAccount(who); setReason(null); setAuth("in"); }} /></main>;

  let page;
  if (path.startsWith("/d/")) page = <DecisionView id={decodeURIComponent(path.slice(3))} />;
  else if (path === "/history") page = <History />;
  else if (path === "/connections") page = <Connections />;
  else if (path === "/pair") page = <Pair code={query.get("c") ?? ""} />;
  else if (path === "/plan") page = <Plan />;
  else if (path === "/settings") page = <Settings />;
  else page = <Inbox />;

  return (
    <div class="shell">
      <Nav path={path} from={state?.from} />
      <main>{page}</main>
      <AlertHost />
    </div>
  );
}

// The OAuth pages need no sign-in and no device key.
const oauth = splitLocalePath(window.location.pathname).path.startsWith("/oauth/");
void localeReady.then(() => render(oauth ? <main class="shell"><OAuthWait /></main> : <App />, document.getElementById("app")!));
