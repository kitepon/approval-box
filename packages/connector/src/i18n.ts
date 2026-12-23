/** CLIの表示言語。LC_ALL・LC_MESSAGES・LANG の順に見て、どれも無ければOSの言語。日本語以外は英語。 */
function japanese(): boolean {
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  return locale.startsWith("ja");
}

export const tr = (ja: string, en: string): string => (japanese() ? ja : en);
