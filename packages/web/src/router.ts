import { useEffect, useState } from "preact/hooks";
import { localePath, splitLocalePath } from "../../server/src/locales.ts";

/** Screens are addressed without the language; the /<locale> prefix of the current address is kept when moving. */
export const withPrefix = (path: string) => {
  const { locale } = splitLocalePath(window.location.pathname);
  return locale ? localePath(locale, path) : path;
};

/** state.from は、相談を開いた元の一覧（履歴から開いたら "history"）。メニューの強調と「戻る」が使う。 */
export type NavState = { from?: "history" } | null;
export function navigate(path: string, state: NavState = null) {
  history.pushState(state, "", withPrefix(path));
  dispatchEvent(new PopStateEvent("popstate"));
}
export const listPath = () => ((history.state as NavState)?.from === "history" ? "/history" : "/");

export function useLocation() {
  const read = () => ({ path: splitLocalePath(window.location.pathname).path, query: new URLSearchParams(window.location.search), state: history.state as NavState });
  const [location, setLocation] = useState(read);
  useEffect(() => {
    const update = () => setLocation(read);
    addEventListener("popstate", update);
    return () => removeEventListener("popstate", update);
  }, []);
  return location;
}

/** リンク。修飾キー付きのクリックはブラウザに任せる。 */
export function linkProps(href: string, state: NavState = null) {
  return {
    href: withPrefix(href),
    onClick: (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      const picked = window.getSelection();
      if (picked && !picked.isCollapsed && event.currentTarget instanceof Node && event.currentTarget.contains(picked.anchorNode)) return; // dragging to copy a card's text is not a click on the card
      event.preventDefault();
      navigate(href, state);
    },
  };
}
