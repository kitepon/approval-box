/** つなぎ直しの待ちを最大3割ずらす（サーバーの再起動で、全部の画面が同時につなぎ直さないように）。 */
export const jittered = (ms: number, random: () => number = Math.random) => Math.round(ms * (1 + 0.3 * random()));
