/**
 * AI decision clarity gate (F4, Owner ruling 2026-12-07).
 * Rejects unreadable requests (empty context, raw code/log dumps, internal IDs or file paths
 * in title/options, bare single-word or <4-char option labels) before check_token issuance or
 * sealing, without logging or persisting rejected text.
 */

export type QualityInput = {
  title?: string;
  context?: string;
  options?: { id: string; label: string }[];
};

const INTERNAL_ID_RE =
  /\b(?:K-[A-Z0-9]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|bot-[0-9a-f]{8}|sha256:[0-9a-f]{8,})\b/i;

const UNIX_ABS_PATH_RE =
  /(?:^|[\s「『(（])\/(?:srv|home|Users|var|etc|tmp|opt|usr|app|Library|System)\/[^\s」』)）]+/;
const HOME_PATH_RE = /(?:^|[\s「『(（])~\/[^\s」』)）]+/;
const WIN_PATH_RE = /\b[A-Za-z]:\\[^\s」』)）]+/;
const REL_CODE_PATH_RE =
  /(?:^|[\s「『(（])(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|kt|kts|swift|cs|py|go|rs|sh|json|ya?ml|toml|md|html|css|sql|log|env)\b/i;

const GENERIC_OPTION_RE =
  /^(?:はい|いいえ|ok|yes|no|cancel|approve|reject|allow|deny|continue|abort|proceed|skip|confirm|キャンセル|承認|承認する|却下|却下する|許可|許可する|拒否|拒否する|続行|続行する|中止|中止する|実行|実行する|同意|同意する|いいですよ|だめ|やめる|やめて|おまかせ)$/i;

const LEADING_RAW_LOG_RE =
  /^(?:```|[\[{]\s*["'{\[]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\[(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\]|(?:Error|TypeError|SyntaxError|ReferenceError|RangeError):|Traceback \(most recent call last\):)/i;

const STACK_FRAME_RE = /^\s+at\s+\S+\s+\(/;

const QUESTION_JA_RE =
  /(?:[？?]\s*$|ますか|ですか|よいですか|いいですか|しますか|でしょうか|ませんか|どちら|どれ|どう|選んで|決めて|承認|許可|確認|判断|採用|公開|実行|削除|変更|切り替え|進め)/;

const QUESTION_EN_RE =
  /^(?:should|do|does|did|can|could|will|would|may|is|are|which|what|how|approve|confirm|choose|select|allow|decide|enable|disable|keep|remove|update|switch|deploy|release|publish)\b/i;

function stripUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, "");
}

function hasInternalIdOrPath(text: string): boolean {
  const withoutUrls = stripUrls(text);
  return (
    INTERNAL_ID_RE.test(withoutUrls) ||
    UNIX_ABS_PATH_RE.test(withoutUrls) ||
    HOME_PATH_RE.test(withoutUrls) ||
    WIN_PATH_RE.test(withoutUrls) ||
    REL_CODE_PATH_RE.test(withoutUrls)
  );
}

function startsWithCodeOrLog(context: string): boolean {
  const trimmed = context.trimStart();
  if (LEADING_RAW_LOG_RE.test(trimmed)) return true;
  const firstTwo = trimmed.split(/\r?\n/, 2);
  return firstTwo.some((line) => STACK_FRAME_RE.test(line));
}

function isVagueOptionLabel(label: string): boolean {
  const norm = label.trim().replace(/[。．.！!？?、,]+$/g, "").trim();
  if ([...norm].length < 4) return true;
  return GENERIC_OPTION_RE.test(norm);
}

/**
 * Returns hard-block quality issues (empty array = passes hard gate).
 * When partial=true (amend_decision), only provided fields are checked.
 */
export function checkDecisionQuality(input: QualityInput, opts: { partial?: boolean } = {}): string[] {
  const issues: string[] = [];
  const partial = opts.partial ?? false;

  if (!partial || input.context !== undefined) {
    const ctx = typeof input.context === "string" ? input.context : "";
    if (!ctx.trim()) {
      issues.push("背景（context）が空です。先頭1〜2文で『何を決めたいか・結論と影響』を平易な言葉で書いてください。");
    } else if (startsWithCodeOrLog(ctx)) {
      issues.push("背景（context）の先頭にコードブロックやログの丸投げを置かず、まず1〜2文の平易な言葉で状況・結論・影響を書いてください。");
    }
  }

  if (!partial || input.title !== undefined) {
    const title = typeof input.title === "string" ? input.title : "";
    if (title && hasInternalIdOrPath(title)) {
      issues.push("件名（title）に内部ID（K-…・UUID・bot-…等）やファイルパスを含めないでください。スマホ通知の1行で判断内容が伝わる自然な言葉に書き換えてください。");
    }
  }

  if (!partial || input.options !== undefined) {
    const options = Array.isArray(input.options) ? input.options : [];
    let hasVague = false;
    let hasIdOrPath = false;
    for (const o of options) {
      const label = typeof o?.label === "string" ? o.label : "";
      if (isVagueOptionLabel(label)) hasVague = true;
      if (hasInternalIdOrPath(label)) hasIdOrPath = true;
    }
    if (hasVague) {
      issues.push("選択肢のラベルは4文字以上で、『選んだ後に何が起きるか』が分かる具体的な動作を書いてください（『はい』『いいえ』『OK』『キャンセル』『承認する』『却下する』『見送る』『進める』等の単体語は使えません）。");
    }
    if (hasIdOrPath) {
      issues.push("選択肢のラベルに内部ID（K-…・UUID・bot-…等）やファイルパスを含めないでください。選んだ後の動作を自然な言葉で書いてください。");
    }
  }

  return issues;
}

/**
 * Soft warning (non-blocking) included in confirm_required when title looks like a bare noun phrase.
 */
export function titleClarityWarning(title: string): string {
  const t = title.trim();
  if (!t) return "";
  if (QUESTION_JA_RE.test(t) || QUESTION_EN_RE.test(t)) return "";
  return "※件名（title）が名詞句のみのように見えます。スマホ通知1行で判断内容が伝わる『〜してよいですか？』『〜はどちらにしますか？』のような問いかけ表現への書き換えを検討してください。\n";
}

export function formatQualityRejection(issues: string[]): string {
  return `申請文の分かりやすさチェックに通らなかったため受け付けていません（check_token 未発行）。以下を直してから出し直してください:\n${issues.map((s) => `- ${s}`).join("\n")}`;
}
