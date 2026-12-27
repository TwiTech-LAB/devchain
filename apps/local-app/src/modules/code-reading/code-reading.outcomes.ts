import { formatToolResultText } from '../mcp/services/utils/tool-result-text';

/**
 * Expected states of a `code` operation. Each one is an HTTP 200 answer with this
 * tag, because the operator gateway turns every non-2xx status into an access denial
 * for OAuth callers. `unavailable` covers missing, denied, linked and non-regular
 * paths alike, so an answer never tells which one applies.
 */
export const CODE_OUTCOMES = [
  'ok',
  'changed',
  'directory',
  'no_content',
  'unavailable',
  'not_a_git_repository',
  'track_unavailable',
  'invalid_pattern',
  'pattern_timeout',
] as const;

export type CodeOutcome = (typeof CODE_OUTCOMES)[number];
export type NoContentReason = 'binary' | 'too_large';

/** The answer of a call whose checkout gives no file set. */
export type CheckoutOutcome = {
  outcome: Extract<CodeOutcome, 'not_a_git_repository' | 'track_unavailable'>;
};

/** The largest tool text of one `code` answer. */
export const CODE_ANSWER_MAX_BYTES = 24 * 1024;

/**
 * The longest prefix of `items` whose answer fits the answer budget as tool text, and at
 * least one item. `answer` builds the whole answer for a prefix; `remaining` is the
 * number of items left out, so the answer can tell the caller how to continue.
 */
export function fitAnswerItems<T>(
  items: readonly T[],
  answer: (kept: readonly T[], remaining: number) => unknown,
): { items: T[]; remaining: number } {
  const fits = (count: number) =>
    Buffer.byteLength(
      formatToolResultText(answer(items.slice(0, count), items.length - count)),
      'utf8',
    ) <= CODE_ANSWER_MAX_BYTES;
  if (items.length === 0 || fits(items.length)) return { items: [...items], remaining: 0 };
  // Tool text grows with each item, so the largest fitting prefix can be searched.
  let low = 1;
  let high = items.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return { items: items.slice(0, low), remaining: items.length - low };
}
