import type { Provider, Role } from "@kitepon/login-billing/web";
import { useEffect, useState } from "preact/hooks";
import { CopyLine } from "./copyline";
import { browserDevice } from "./device.ts";
import { locale, t, legalHref } from "./i18n.ts";
import { type Config, loginConfig, redirectOptions } from "./idlogin";
import { LanguagePicker } from "./language";

export const INSTALL = "npx -y approval-box@latest setup";
/** The QR's life: the browser's consent in it lasts 10 minutes (login-billing 1.59). */
const QR_MS = 600_000;
const BACK = "approval-box.signin-from"; // the address the sign-in started on (a /pair link), restored after the provider's return
function goBack() {
  const to = sessionStorage.getItem(BACK) ?? "/";
  sessionStorage.removeItem(BACK);
  history.replaceState(null, "", to.startsWith("/") && !to.startsWith("//") ? to : "/");
  dispatchEvent(new PopStateEvent("popstate")); // the router reads the address again
}
const POLL_MS = 3000; // keys/me is limited to 30 calls a minute per source with the other keys routes

const untilText = (ms: number) => new Intl.DateTimeFormat(locale(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));

/** S1b: why a signed-in browser is back here. A clock that is off has its own text; anything else (key removed from the phone, key gone) the generic one. */
function Reason({ code }: { code: string }) {
  return <p class="notice" role="status">{code === "time_off" ? t("この端末の時計がずれています。時計を合わせてから、もう一度試してください。") : t("ログインが切れました。もう一度ログインしてください。")}</p>;
}

/**
 * S1 and S2. The browser signs in with Google or Apple itself (the id token goes only into the QR), shows the QR, and waits until a phone of the
 * same account reads it and admits this browser as a child (keys/me answers its entry). Then it is one device of the account like the phone apps.
 */
export function Login({ reason, onLogin }: { reason: string | null; onLogin: (who: { entry: string; role: Role }) => void }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [qr, setQr] = useState<{ svg: string; text: string; until: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { loginConfig().then(setConfig, () => setError(t("サーバーにつながりません。通信を確かめてください。"))); }, []);
  // Back from the provider (login-billing 1.67): the QR of the request this tab started, or nothing to finish.
  useEffect(() => {
    browserDevice().finishRequest().then((request) => {
      if (location.pathname.startsWith("/auth/")) goBack(); // the callback address is only the way back
      if (request) setQr({ svg: request.svg, text: request.qr, until: Date.now() + QR_MS });
    }, (e: { code?: string }) => { goBack(); if (e.code !== "sign_in_cancelled") setError(t("ログインできませんでした。")); }); // a cancel is the person's own choice
  }, []);

  useEffect(() => {
    if (!qr) return;
    let alive = true;
    (async () => {
      while (alive) {
        if (Date.now() > qr.until) { setQr(null); setError(t("QRの期限が切れました。もう一度ログインしてください。")); return; }
        try {
          const who = await browserDevice().me();
          if (who && alive) {
            void navigator.storage?.persist?.().catch(() => false); // keeps the key from eviction; a refusal changes nothing
            return onLogin(who);
          }
        } catch { /* offline for a moment: keep waiting */ }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    })();
    return () => { alive = false; };
  }, [qr]);

  async function start(provider: Provider) {
    setError(null);
    setBusy(true);
    // This tab leaves for the provider; the effect above finishes on the way back.
    try { sessionStorage.setItem(BACK, location.pathname + location.search); await browserDevice().startRequest(redirectOptions(config!, provider)); }
    catch { setError(t("ログインできませんでした。")); setBusy(false); }
  }

  if (qr) return (
    <section class="login">
      <h1>Approval Box</h1>
      <div class="library-login">
        <h2>{t("スマホの承認を待っています")}</h2>
        <p>{t("同じアカウントの iPhone・iPad・Mac・Android の Approval Box アプリでこの QR を読んでください")}</p>
        <p class="muted">{t("購入に使う、カメラのあるスマートフォンで読むのがお勧めです。")}</p>
        <div class="browser-qr" role="img" aria-label={t("QRコード")} dangerouslySetInnerHTML={{ __html: qr.svg }} />
        <CopyLine text={qr.text} label={t("コードをコピー")} />{/* login-billing 1.70 §11.12: the QR's own text, for a phone without a camera */}
        <p class="muted">{t("{time}まで有効", { time: untilText(qr.until) })}</p>
        <button class="ghost" onClick={() => setQr(null)}>{t("やめる")}</button>
      </div>
    </section>
  );

  const google = !!config?.google_client_id, apple = !!config?.apple_services_id;
  // No client id at all is a server misconfiguration: the screen must not be silently without a way in.
  const shown = error ?? (config && !google && !apple ? t("ログインできませんでした。") : null);
  return (
    <section class="login">
      <img class="app-icon" src="/icon.svg" alt="" width="72" height="72" />
      <h1>Approval Box</h1>
      <p>{t("AIの相談に、スマホやPCから答えます。")}</p>
      {reason !== null && <Reason code={reason} />}
      {(google || apple) && <p>{t("Google か Apple でログインすると QR が出ます。同じアカウントの iPhone・iPad・Mac・Android の Approval Box アプリでその QR を読むと、このブラウザが使えるようになります。")}</p>}
      <div class="idlogin">
        {google && <button class="primary wide" disabled={busy} onClick={() => start("google")}>{t("Googleでログイン")}</button>}
        {apple && <button class="apple-button" disabled={busy} onClick={() => start("apple")}>{t("Appleでサインイン")}</button>}
      </div>
      {shown && <p class="error" role="alert">{shown}</p>}
      <details class="first-time">
        <summary>{t("はじめての方へ")}</summary>
        <ol>
          <li>{t("iPhone・iPad・Mac・Android の Approval Box アプリで「この端末で始める・再開」を押し、契約します（ログインは要りません）。契約した端末が親端末になります。")}</li>
          <li>{t("PCでコマンドを実行して、AIとつなぎます。")}<CopyLine text={INSTALL} /></li>
          <li>{t("このブラウザを使うには、親端末の 設定 で Apple か Google に連携してから、この画面で同じアカウントでログインし、出た QR を親端末の 設定 > ほかの端末 で読み取ります。")}</li>
        </ol>
      </details>
      <p class="links">
        {([["/terms.html", t("利用規約")], ["/privacy.html", t("プライバシーポリシー")], ["/support.html", t("サポート")]] as const).map(([page, label]) => (
          // Legal bodies exist in Japanese and English only: say so before the other 42 locales follow the link.
          <a href={legalHref(page)} hrefLang={locale() === "ja" ? undefined : "en"} target="_blank" rel="noopener">{locale() === "ja" ? label : `${label} (EN)`}</a>
        ))}
        <a href="https://kitepon.dev/" target="_blank" rel="noopener">kitepon.dev</a>
        <a href="https://github.com/kitepon/approval-box" target="_blank" rel="noopener">GitHub</a>
      </p>
      <LanguagePicker />
    </section>
  );
}
