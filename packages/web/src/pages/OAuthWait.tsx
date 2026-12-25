import { qrSvg } from "@kitepon/login-billing/web";
import { useEffect, useState } from "preact/hooks";
import { splitLocalePath } from "../../../server/src/locales.ts";
import { CopyLine } from "../copyline";
import { locale, t, useLocale } from "../i18n.ts";
import { LanguagePicker } from "../language";

type Status = { status: "waiting" | "approved" | "denied" | "expired" | "used"; client_name: string; loopback: boolean; code?: string; qr_url?: string; expires_at: string; redirect?: string };
const POLL_MS = 2000;

/**
 * The page a remote MCP client opens (docs/architecture/remote-mcp-oauth.md). No sign-in: a parent app approves with the pairing QR or code.
 * `/oauth/authorize` reaches the Web client only when the server refused the request (400).
 */
export function OAuthWait() {
  useLocale();
  const refused = splitLocalePath(location.pathname).path !== "/oauth/wait";
  const [key] = useState(() => {
    const hash = new URLSearchParams(location.hash.slice(1));
    return { id: hash.get("r") ?? "", secret: hash.get("s") ?? "", busy: hash.get("error") === "rate_limited" };
  });
  // No request to poll: the server refused the authorization, or the address lost its fragment.
  const invalid = !key.busy && (refused || !key.id || !key.secret);
  const [state, setState] = useState<Status | null>(null);
  const [problem, setProblem] = useState<"gone" | "offline" | null>(null);
  const call = async (method: "GET" | "POST", path = "") => {
    const res = await fetch(`/oauth/requests/${encodeURIComponent(key.id)}${path}`, { method, headers: { "x-request-secret": key.secret } });
    if (res.status === 404) return setProblem("gone");
    if (!res.ok) throw new Error(String(res.status));
    const next = await res.json() as Status;
    setProblem(null);
    setState(next);
    return next;
  };
  useEffect(() => { document.title = t("AIをつなぐ") + " — Approval Box"; });
  useEffect(() => {
    if (invalid || key.busy) return;
    let alive = true;
    (async () => {
      while (alive) {
        try {
          const next = await call("GET");
          if (!next) return;
          if (next.redirect) return location.replace(next.redirect);
          if (next.status !== "waiting") return;
        } catch { setProblem("offline"); }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    })();
    return () => { alive = false; };
  }, []);

  async function cancel() {
    try {
      const next = await call("POST", "/cancel");
      if (next?.redirect) location.replace(next.redirect);
    } catch { setProblem("offline"); }
  }

  const status = state?.status;
  const name = state?.client_name ?? "";
  return (
    <section class="login">
      <h1>{t("AIをつなぐ")}</h1>
      {key.busy && <p class="notice" role="status">{t("接続の開始が多すぎます。少し待ってから、接続するアプリでもう一度接続してください。")}</p>}
      {invalid && <p class="error" role="alert">{t("この接続の要求は正しくないため、進められません。接続するアプリで、もう一度接続してください。")}</p>}
      {(problem === "gone" || status === "expired") && <p class="notice" role="status">{t("期限が切れました。接続するアプリで、もう一度接続してください。")}</p>}
      {problem === "offline" && <p class="error" role="alert">{t("サーバーにつながりません。通信を確かめてください。")}</p>}
      {(status === "approved" || status === "used") && <p class="notice" role="status">{t("許可しました。{name}の画面で接続が続きます。", { name })}</p>}
      {status === "denied" && <p class="notice" role="status">{t("許可しませんでした。{name}は接続されません。", { name })}</p>}
      {state && status === "waiting" && problem !== "gone" && (
        <div class="library-login">
          <dl class="pairing"><dt>{t("接続元")}</dt><dd>{name}</dd></dl>
          {state.loopback && <p class="notice">{t("このコンピュータのアプリへ戻ります。自分で接続を始めた覚えがなければ、許可しないでください。")}</p>}
          <p>{t("Approval Box アプリの「{tab}」で、この QR コードを読むか、コードを入力してください。", { tab: t("接続") })}</p>
          <div class="browser-qr" role="img" aria-label={t("QRコード")} dangerouslySetInnerHTML={{ __html: qrSvg(state.qr_url!) }} />
          <CopyLine text={state.code!} label={t("コードをコピー")} />
          <p class="muted">{t("{time}まで有効", { time: new Intl.DateTimeFormat(locale(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(state.expires_at)) })}</p>
          <button class="ghost" onClick={cancel}>{t("やめる")}</button>
        </div>
      )}
      <LanguagePicker />
    </section>
  );
}
