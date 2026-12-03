// Product ID and in-memory per-client rate limiter (the retired login-billing 0.22.4 createLibrary form was removed in s01b).

/** 月額の商品（App Store・Google Playで同じID）。 */
export const PRODUCT_ID = "dev.kitepon.approvalbox.monthly";

/** 接続元ごとの回数制限。メモリだけで持ち、接続元は保存もログにも出さない。 */
export function rateLimiter(limit: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, { n: number; until: number }>();
  let nextSweep = 0;
  return (client: string) => {
    const t = now();
    if (t >= nextSweep) {
      nextSweep = t + windowMs;
      for (const [key, hit] of hits) if (hit.until <= t) hits.delete(key);
    }
    const hit = hits.get(client);
    if (!hit || hit.until <= t) { hits.set(client, { n: 1, until: t + windowMs }); return true; }
    return ++hit.n <= limit;
  };
}
