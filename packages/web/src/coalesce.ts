/**
 * One load shared by everyone who asks for the same `key`. A newer key while it runs gets exactly one more load after it, so a burst of
 * changes ends in one trailing fetch and no change is dropped. A load older than `staleMs` is not waited for (a silent connection).
 */
export function coalesce<T>(load: () => Promise<T>, key: () => string, staleMs = 30_000, now: () => number = Date.now) {
  let flight: { key: string; at: number; done: Promise<T> } | undefined;
  let trailing: Promise<T> | undefined;
  function start(): Promise<T> {
    const entry = { key: key(), at: now(), done: undefined as unknown as Promise<T> };
    flight = entry;
    entry.done = load().finally(() => { if (flight === entry) flight = undefined; });
    return entry.done;
  }
  return function shared(): Promise<T> {
    if (!flight || now() - flight.at > staleMs) return start();
    if (flight.key === key()) return flight.done;
    const next = () => { trailing = undefined; return shared(); };
    return (trailing ??= flight.done.then(next, next));
  };
}
