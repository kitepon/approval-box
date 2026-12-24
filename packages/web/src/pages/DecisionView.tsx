import { systemMessage, t } from "../i18n.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, isNoContract } from "../api";
import { listPath, navigate } from "../router";
import { bump, localHistory, useBump } from "../store";
import { ago, dateTime, deadlineText, DELIVERY_LABEL, FIELD_LABEL, URGENCY_LABEL } from "../format";
import type { Decision } from "../types";
import { SafeMarkdown } from "../markdown";
import { Plan } from "./Plan";
import { Source } from "./Source";
import { ACCEPT, RequestImages, AttachmentList, MAX_COUNT, useDraftAttachments } from "./Attachments";

/** 背景は安全なMarkdown（XSS対策済み・HTML直描画なし）で出す。 */
function PlainText({ text }: { text: string }) {
  return <SafeMarkdown text={text} />;
}

export function DecisionView({ id }: { id: string }) {
  const HISTORY_KIND: Record<string, string> = { created: t("申請"), amended: t("修正"), held: t("保留"), unheld: t("保留を戻した"), answered: t("回答"), cancelled: t("取り下げ") };
  const tick = useBump();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [noContract, setNoContract] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  // A secret lives only in this field's state until it is sent; it is never written to the history copy, the URL or a log.
  const [secret, setSecret] = useState("");
  const [reveal, setReveal] = useState(false);
  const swipe = useRef<{ x: number; y: number; at: number } | null>(null);
  const exitAnimation = useRef<Animation | null>(null);
  const shown = useRef<Decision | null>(null);
  const drafts = useDraftAttachments(id, decision?.status === "pending" || decision?.status === "held");

  useEffect(() => { setSecret(""); setReveal(false); }, [id]);

  useEffect(() => () => {
    exitAnimation.current?.cancel();
    exitAnimation.current = null;
    swipe.current = null;
  }, [id]);

  const readId = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    // Opening reads the request; a redraw signal uses what the events and this page's own writes already brought.
    const held = readId.current === id ? localHistory.current(id) : undefined;
    readId.current = id;
    (held ? Promise.resolve(held) : localHistory.view(id)).then((d) => {
      if (!alive) return;
      const before = shown.current;
      if (before && before.version !== d.version && before.status !== "answered") {
        if (d.status === "cancelled") setNotice(t("AIがこの申請を取り下げました。"));
        else if (d.history.at(-1)?.kind === "amended" && d.history.at(-1)?.by === "ai") setNotice(t("AIが内容を直しました。内容を確かめてから答えてください。"));
      }
      shown.current = d;
      setDecision(d);
      setError(null);
    }).catch((e: Error) => { if (alive) isNoContract(e) ? setNoContract(true) : setError(e.message); });
    return () => { alive = false; };
  }, [id, tick]);

  if (noContract) return <Plan />;
  if (error) return <section><p class="error">{systemMessage(error)}</p><button class="ghost" onClick={() => navigate("/")}>{t("受信一覧へ")}</button></section>;
  if (!decision) return <section><p class="muted">{t("読み込み中…")}</p></section>;
  const d = decision;
  const open = d.status === "pending" || d.status === "held";
  const last = d.history.at(-1);
  const attached = drafts.items.length ? { attachment_ids: drafts.items.map((a) => a.id) } : {};
  const chosen = d.options.some((o) => o.id === selected) ? selected : null;

  async function act(path: string, body?: unknown) {
    setBusy(true);
    try {
      // an answer also goes into this browser's history at once
      const updated = await localHistory.write(d.id, api<Decision>("POST", `/decisions/${encodeURIComponent(d.id)}/${path}`, body));
      shown.current = updated;
      setDecision(updated);
      setNotice(null);
      bump();
      if (path === "answer") { setSelected(null); setText(""); setSecret(""); setReveal(false); } // 答えた相談にとどまる（一覧へは飛ばない）
    } catch (e) {
      if (isNoContract(e)) return setNoContract(true);
      if (e instanceof ApiError && e.body.decision) {
        shown.current = e.body.decision;
        setDecision(e.body.decision);
      }
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copyResume() {
    try { await navigator.clipboard.writeText(d.resume_phrase); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { prompt(t("コピーしてください"), d.resume_phrase); }
  }

  return (
    <section class="decision"
      onTouchStart={(e) => {
        swipe.current = null;
        if (exitAnimation.current || busy || drafts.uploading || e.touches.length !== 1) return;
        if ((e.target as Element).closest("button,a,input,textarea,select,summary,[contenteditable]")) return;
        if (window.getSelection()?.toString()) return;
        swipe.current = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY, at: Date.now() };
      }}
      onTouchMove={(e) => {
        const start = swipe.current;
        if (!start) return;
        if (e.touches.length !== 1 || Math.abs(e.touches[0]!.clientY - start.y) > 30 || window.getSelection()?.toString()) {
          swipe.current = null;
          e.currentTarget.style.transform = "";
          return;
        }
        const dx = e.touches[0]!.clientX - start.x;
        const dy = Math.abs(e.touches[0]!.clientY - start.y);
        if (Math.abs(dx) > 10 && Math.abs(dx) > dy * 2 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
          e.currentTarget.style.transform = `translateX(${dx}px)`;
        }
      }}
      onTouchCancel={(e) => { swipe.current = null; e.currentTarget.style.transform = ""; }}
      onTouchEnd={(e) => {
        const start = swipe.current;
        swipe.current = null;
        const panel = e.currentTarget;
        const from = panel.style.transform || "translateX(0)";
        panel.style.transform = "";
        if (!start || busy || drafts.uploading || e.touches.length || !e.changedTouches.length || window.getSelection()?.toString()) return;
        const distance = e.changedTouches[0]!.clientX - start.x;
        const dx = Math.abs(distance);
        const dy = Math.abs(e.changedTouches[0]!.clientY - start.y);
        if (dx < 80 || dx <= dy * 2 || Date.now() - start.at >= 800) {
          if (!matchMedia("(prefers-reduced-motion: reduce)").matches) panel.animate([
            { transform: from }, { transform: "translateX(0)" },
          ], { duration: 120, easing: "ease-out" });
          return;
        }
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) { navigate(listPath()); return; }
        panel.inert = true;
        const animation = panel.animate([
          { transform: from },
          { transform: `translateX(${Math.sign(distance) * Math.max(innerWidth, panel.offsetWidth)}px)` },
        ], { duration: 180, easing: "ease-in", fill: "forwards" });
        exitAnimation.current = animation;
        void animation.finished.then(() => { if (panel.isConnected) navigate(listPath()); }).catch(() => {
          // Leaving by another route cancels the animation during cleanup.
        }).finally(() => { panel.inert = false; });
      }}>
      <button class="back" onClick={() => history.length > 1 ? history.back() : navigate(listPath())}>{t("戻る")}</button>
      {notice && <p class="notice">{systemMessage(notice)}</p>}
      {d.content_removed && <p class="notice">{t("この申請の中身はサーバーから消えました。この端末の履歴にもありません。")}</p>}
      <h1>{t("相談")}</h1>
      <div class="card-meta">
        <Source source={d.source} />
        <span class="time">{ago(d.created_at)}</span>
      </div>
      <h2 class="request-title">{d.title}</h2>
      <div class="card-tags">
        <span class={`tag ${d.urgency === "high" ? "tag-high" : ""}`}>{URGENCY_LABEL[d.urgency] ?? d.urgency}</span>
        {d.deadline && <span class="tag">{deadlineText(d.deadline)}</span>}
        {d.source.test && <span class="tag tag-test">{t("テスト")}</span>}
        {d.source.connection_label && <span class="tag">{t("接続:")} {d.source.connection_label}</span>}
      </div>
      {last?.kind === "amended" && last.by === "ai" && (
        <div class="amended">
          <strong>{t("AIが修正しました")}</strong>（{(last.fields ?? []).map((f) => FIELD_LABEL[f] ?? f).join("・")}）
          {last.note && <div>{last.note}</div>}
        </div>
      )}
      {d.distinct_reason && <div class="amended"><strong>{t("似た申請と別件である理由")}</strong><div>{d.distinct_reason}</div></div>}
      {d.context && <><h2>{t("背景")}</h2><PlainText text={d.context} /></>}
      <RequestImages decisionId={d.id} items={d.request_attachments ?? []} />

      {open && d.input_mode === "secret" && (
        <form class="answer secret-entry" onSubmit={(e) => { e.preventDefault(); if (secret) void act("answer", { secret, version: d.version }); }}>
          <h2>{t("秘密情報を入力")}</h2>
          <label class="field">
            <span>{t("秘密情報")}</span>
            <input type={(reveal ? "text" : "password") as "text"} value={secret} onInput={(e) => setSecret((e.target as HTMLInputElement).value)}
              autoComplete="off" autoCapitalize="off" spellcheck={false} disabled={busy} />
          </label>
          <button type="button" class="ghost small" aria-pressed={reveal} onClick={() => setReveal(!reveal)}>{reveal ? t("隠す") : t("表示する")}</button>
          <p class="muted">{t("送信しても、申請にも履歴にも内容は保存されません。受け取る側が取りに来るまで、暗号化して5分だけ預かります。")}</p>
          <div class="answer-origin"><Source source={d.source} /></div>
          <div class="row">
            <button type="button" class="ghost" disabled={busy} onClick={() => act("answer", { secret_cancelled: true, version: d.version })}>{t("キャンセル")}</button>
            <button class="primary" type="submit" disabled={busy || !secret}>{t("送信")}</button>
          </div>
        </form>
      )}

      {open && d.input_mode !== "secret" && (
        <div class="answer">
          <h2>{t("どう進める？")}</h2>
          <div class="options" role="radiogroup" aria-label={t("どう進める？")}>
            {d.options.map((o) => (
              <button key={o.id} role="radio" aria-checked={chosen === o.id} class={`option ${d.recommendation === o.id ? "recommended" : ""} ${chosen === o.id ? "selected" : ""}`} disabled={busy}
                onClick={() => setSelected(chosen === o.id ? null : o.id)}>
                {o.label}
                {d.recommendation === o.id && <span class="badge">{t("AIの推奨")}</span>}
              </button>
            ))}
          </div>
          <label class="field">
            <span>{t("補足・別の指示")}</span>
            <textarea rows={3} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} placeholder={t("選択肢を選ばずに、文だけで指示し直すこともできます")} />
          </label>
          <div class="field">
            <AttachmentList decisionId={d.id} items={drafts.items} onRemove={drafts.remove} />
            {drafts.uploading > 0 && <p class="muted">{t("アップロード中…")}</p>}
            {drafts.error && <p class="error">{systemMessage(drafts.error)}</p>}
            {drafts.items.length < MAX_COUNT && (
              <label class="file-pick">{t("画像・書類を添付")} <input type="file" multiple accept={ACCEPT} disabled={busy} onChange={(e) => { const input = e.target as HTMLInputElement; void drafts.add(input.files).then(() => { input.value = ""; }); }} />
              </label>
            )}
            <span class="muted">{t("最大10件・1件20MB・合計50MB")}</span>
          </div>
          <div class="answer-origin">
            <Source source={d.source} />
          </div>
          <div class="row">
            {d.status === "held"
              ? <button class="ghost" disabled={busy} onClick={() => act("unhold")}>{t("保留を解除")}</button>
              : <button class="ghost" disabled={busy} onClick={() => act("hold")}>{t("保留する")}</button>}
            <button class="primary" disabled={busy || drafts.uploading > 0 || (!chosen && !text.trim() && !drafts.items.length)}
              onClick={() => act("answer", { ...(chosen ? { option_id: chosen } : {}), ...(text.trim() ? { text: text.trim() } : {}), ...attached, version: d.version })}>
              {t("回答を送信")}
            </button>
          </div>
        </div>
      )}

      {d.status === "answered" && d.answer && (
        <div class="result">
          {d.answer.secret_submitted && <div><strong>{t("秘密情報を送信しました（内容は保存していません）")}</strong></div>}
          {!d.answer.secret_submitted && <div><strong>{t("あなたの回答")}</strong> {d.answer.option_id ? d.options.find((o) => o.id === d.answer!.option_id)?.label : d.answer.text ? t("（文で回答）") : t("（添付で回答）")}</div>}
          {d.answer.text && <div class="answer-text">{d.answer.text}</div>}
          {d.answer.attachments?.length ? <AttachmentList decisionId={d.id} items={d.answer.attachments} /> : null}
          <div class={`delivery delivery-${d.delivery}`}>{DELIVERY_LABEL[d.delivery ?? ""] ?? d.delivery}</div>
          {d.input_mode !== "secret" && d.delivery === "unknown" && <p class="muted">{t("AIへ届いたか確かめられませんでした。元の会話に下の一言を送ると、AIが答えを取りに来ます。")}</p>}
          {d.input_mode !== "secret" && d.delivery === "waiting" && d.source.via === "remote" && <p class="muted">{t("チャットへ戻った時に、AIが答えを受け取ります。")}</p>}
          {d.input_mode !== "secret" && <button class="ghost copy" onClick={copyResume}>{copied ? t("コピーしました") : t("再開の一言をコピー")}</button>}
        </div>
      )}
      {d.status === "cancelled" && <div class="result"><strong>{d.input_mode === "secret" ? t("秘密入力をキャンセルしました") : t("AIが取り下げました")}</strong>{d.cancel_reason && <div>{d.input_mode === "secret" ? systemMessage(d.cancel_reason) : d.cancel_reason}</div>}</div>}


      <details class="history">
        <summary>{t("履歴")}</summary>
        <ul>
          {d.history.map((h, i) => (
            <li key={i}>{dateTime(h.at)} {h.by === "ai" ? "AI" : t("あなた")}: {HISTORY_KIND[h.kind] ?? h.kind}{h.fields?.length ? `（${h.fields.map((f) => FIELD_LABEL[f] ?? f).join("・")}）` : ""}{h.note ? ` — ${h.note}` : ""}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}
