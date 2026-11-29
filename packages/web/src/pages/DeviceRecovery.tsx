import type { Provider } from "@kitepon/login-billing/web";
import { useEffect, useRef, useState } from "preact/hooks";
import { account, browserDevice, setAccount } from "../device.ts";
import { type Config, loadAppleScript, loginConfig, signInOnDevice } from "../idlogin.tsx";
import { t } from "../i18n.ts";

export function DeviceRecovery() {
  const [config, setConfig] = useState<Config>();
  const [role, setRole] = useState(account()?.role);
  const [provider, setProvider] = useState<Provider>();
  const [code, setCode] = useState("");
  const [reply, setReply] = useState("");
  const [prompt, setPrompt] = useState<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    void loginConfig().then((config) => {
      setConfig(config);
      if (config.apple_services_id) void loadAppleScript().catch(() => {});
    });
    void refreshRole().catch(() => {});
    return () => operation.current?.abort();
  }, []);

  async function refreshRole() {
    const who = await browserDevice().me();
    if (who?.entry !== account()?.entry) {
      setRole(undefined);
      return undefined;
    }
    setAccount(who);
    setRole(who?.role);
    return who?.role;
  }

  useEffect(() => {
    if (!reply) return;
    const timer = setInterval(() => {
      void refreshRole().then((role) => {
        if (role === "child") setReply("");
      }).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [reply]);

  async function run(mode: "recover" | "authorize") {
    const signInConfig = config, chosen = provider ?? (config?.apple_services_id ? "apple" : "google");
    if (!signInConfig?.recovery_audiences || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError("");
    const device = browserDevice(signInConfig.recovery_audiences);
    const signIn = (nonce: string) => new Promise<string>((resolve, reject) => {
      const signal = controller.signal;
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      // The recovery read can outlast the browser's popup activation from the first click.
      setPrompt(() => () => {
        setPrompt(null);
        if (!signal.aborted) void signInOnDevice(signInConfig, chosen, nonce).then(resolve, reject);
      });
    });
    try {
      if (mode === "recover") {
        const who = await device.recoverParent({ provider: chosen, signIn });
        if (who.entry !== account()?.entry) throw new Error("entry_changed");
        setAccount(who);
        setRole(who.role);
      } else {
        const link = await device.answerCode(code.trim(), { provider: chosen, signIn }, (requested) =>
          !controller.signal.aborted && confirm(requested === "parent" ? t("このスマホに親を引き継ぎますか？") : t("この端末を追加しますか？")));
        if (link) {
          setCode("");
          setCopied(false);
          setReply(link);
        }
      }
    } catch (cause) {
      if ((await refreshRole().catch(() => undefined)) === "parent" && mode === "recover") return;
      const reason = (cause as { code?: string }).code;
      if (controller.signal.aborted || reason === "popup_closed") return;
      setError(reason === "other_account" ? t("元のアカウントでサインインしてください。") : t("機種変更を続けられませんでした。もう一度お試しください。"));
    } finally {
      operation.current = null;
      setPrompt(null);
      setBusy(false);
    }
  }

  if (!config?.recovery_audiences || (!config.apple_services_id && !config.google_client_id) || !role) {
    return <p class="muted">{t("この端末は、ほかの端末をログインさせられません。止めるときは、承認したスマホの 設定 → ほかの端末 から止めます。")}</p>;
  }

  return <>
    {role === "child" ? <p>{t("前の親端末が使えないときは、この端末で引き継げます。前の親端末は外れます。")}</p> : <p role="status">{t("このブラウザーが親端末です。")}</p>}
    {role === "parent" && !reply && <label class="field">
      <span>{t("新しい端末の参加コード")}</span>
      <input value={code} autoComplete="off" onInput={(event) => setCode(event.currentTarget.value)} disabled={busy} />
    </label>}
    {reply ? <div>
      <label class="field">
        <span>{t("この返信リンクを新しいスマホに貼り付けてください。")}</span>
        <input readOnly value={reply} onFocus={(event) => event.currentTarget.select()} />
      </label>
      <button class="ghost" onClick={async () => {
        try { await navigator.clipboard.writeText(reply); setCopied(true); } catch { setCopied(false); }
      }}>{copied ? t("コピーしました") : t("返信リンクをコピー")}</button>
      <button class="ghost" onClick={() => { setReply(""); void refreshRole().catch(() => {}); }}>{t("閉じる")}</button>
    </div> : <>
      {config.apple_services_id && config.google_client_id && <label class="field">
        <span>{t("元のアカウント")}</span>
        <select value={provider ?? "apple"} onChange={(event) => setProvider(event.currentTarget.value as Provider)} disabled={busy}>
          <option value="apple">Apple</option>
          <option value="google">Google</option>
        </select>
      </label>}
      {prompt ? <button class="primary" onClick={prompt}>{(provider ?? (config.apple_services_id ? "apple" : "google")) === "apple" ? t("Appleでサインイン") : t("Googleでログイン")}</button>
        : <button class="primary" onClick={() => void run(role === "child" ? "recover" : "authorize")} disabled={busy || (role === "parent" && !code.trim())}>{role === "child" ? t("前の親端末から引き継ぐ") : t("新しい端末のコードを承認する")}</button>}
      {busy && <button class="ghost" onClick={() => operation.current?.abort()}>{t("やめる")}</button>}
    </>}
    {error && <p class="error" role="alert">{error}</p>}
  </>;
}
