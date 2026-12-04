import { useState } from "preact/hooks";
import { t } from "./i18n.ts";

/** コマンドやコードの1行とコピーのボタン（既定は「コマンドをコピー」）。クリップボードが使えない時は、選んでコピーできる入力欄を出す。 */
export function CopyLine({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="copyline">
      <code>{text}</code>
      <button class="ghost small" onClick={async () => {
        try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { prompt(t("コピーしてください"), text); }
      }}>{copied ? t("コピーしました") : label ?? t("コマンドをコピー")}</button>
    </div>
  );
}
