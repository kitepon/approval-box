import { useEffect, useState } from "preact/hooks";
import { api, fetchAttachment, isNoContract } from "./api";
import { coalesce } from "./coalesce.ts";
import { account } from "./device.ts";
import { createHistory, IndexedDbHistoryStore } from "./history.ts";
import type { Decision, Me } from "./types";

type Listener = () => void;
const listeners = new Set<Listener>();
let version = 0;
let openVersion = 0;

/** サーバーからの知らせ（SSE）で画面を取り直す合図。`local` は未決一覧に関わらない変化（配送の状態・履歴の控え）。 */
export function bump(scope: "all" | "local" = "all") {
  version++;
  if (scope === "all") openVersion++;
  for (const listener of listeners) listener();
}

export function useBump(read: () => number = () => version): number {
  const [, set] = useState(0);
  useEffect(() => {
    const listener = () => set((n) => n + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return read();
}

export function useResource<T>(load: () => Promise<T>, deps: unknown[] = [], read?: () => number) {
  const tick = useBump(read);
  const [state, setState] = useState<{ data?: T; error?: string; noContract?: boolean; loading: boolean }>({ loading: true });
  useEffect(() => {
    let alive = true;
    load().then((data) => alive && setState({ data, loading: false })).catch((error: Error) => alive && setState({ error: error.message, noContract: isNoContract(error), loading: false }));
    return () => { alive = false; };
  }, [tick, ...deps]);
  return state;
}

/** 未決一覧はメニューと受信で分け合う（取得中のものだけ。終わった結果は持ち越さない）。 */
const loadOpen = coalesce(
  () => api<{ items: Decision[] }>("GET", "/decisions?status=pending,held&limit=200").then((r) => r.items),
  () => `${account()?.entry}:${openVersion}`,
);
export const useOpen = () => useResource(loadOpen, [], () => openVersion);
/** This browser's history (history.ts): decided requests stay here after the server deletes their content. */
export const localHistory = createHistory({ store: new IndexedDbHistoryStore(), call: (method, path) => api(method, path), fetchFile: fetchAttachment, entry: () => account()?.entry, onChange: () => bump("local") });
/** A file of a request: this browser's history copy first (the server removes the files at its purge), else the server. */
export const attachmentBlob = async (decisionId: string, attachmentId: string) => (await localHistory.file(decisionId, attachmentId)) ?? fetchAttachment(decisionId, attachmentId);
export const loadClosed = () => localHistory.list();
export const loadMe = () => api<Me>("GET", "/me");
