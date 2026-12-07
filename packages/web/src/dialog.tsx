import { useEffect, useRef, useState } from "preact/hooks";
import { systemMessage, t } from "./i18n.ts";

// S9: 失敗はこの1つの警告で出す（題は「確認してください」）。ブラウザ標準のalertは題を付けられない。
type DialogState =
  | { kind: "alert"; message: string }
  | { kind: "confirm"; message: string; confirmLabel: string; resolve: (ok: boolean) => void };

let openDialog: (state: DialogState) => void = () => {};
export const showAlert = (message: string) => openDialog({ kind: "alert", message });
export const showConfirm = (message: string, confirmLabel = t("続ける")) =>
  new Promise<boolean>((resolve) => openDialog({ kind: "confirm", message, confirmLabel, resolve }));

export function AlertHost() {
  const [state, setState] = useState<DialogState | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { openDialog = setState; return () => { openDialog = () => {}; }; }, []);
  useEffect(() => { if (state !== null && !dialog.current?.open) dialog.current?.showModal(); }, [state]);
  if (state === null) return null;
  function close(ok: boolean) {
    const cur = state;
    setState(null);
    if (cur?.kind === "confirm") cur.resolve(ok);
  }
  return (
    <dialog ref={dialog} class="alert" role="alertdialog" aria-labelledby="alert-title" onClose={() => close(false)}>
      <h2 id="alert-title">{t("確認してください")}</h2>
      <p>{systemMessage(state.message)}</p>
      {state.kind === "alert" ? (
        <form method="dialog"><button class="primary" autoFocus>{t("閉じる")}</button></form>
      ) : (
        <div class="row">
          <button type="button" class="ghost" onClick={() => close(false)}>{t("キャンセル")}</button>
          <button type="button" class="primary" autoFocus onClick={() => close(true)}>{state.confirmLabel}</button>
        </div>
      )}
    </dialog>
  );
}
