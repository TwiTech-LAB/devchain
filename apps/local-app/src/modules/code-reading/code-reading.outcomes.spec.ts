import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import { CODE_ANSWER_MAX_BYTES, fitAnswerItems } from './code-reading.outcomes';

// A pure function over tool text: the unit layer measures the real formatter without I/O.
describe('fitAnswerItems', () => {
  const answer = (kept: readonly string[], remaining: number) => ({
    outcome: 'ok',
    items: kept,
    ...(remaining > 0 && { next: `Call again after ${kept.at(-1)}; ${remaining} more.` }),
  });
  const bytes = (value: unknown) => Buffer.byteLength(formatToolResultText(value), 'utf8');

  it.each([
    ['short items', 2_000, 40],
    ['items moved into sections', 300, 2_000],
    ['multi-byte items', 500, 300],
  ])(
    'keeps the tool text of %s within the limit and cuts on an item boundary',
    (_name, count, size) => {
      const items = Array.from({ length: count }, (_, i) => `${i}:${'é'.repeat(size)}`);

      const fitted = fitAnswerItems(items, answer);

      expect(fitted.items).toEqual(items.slice(0, fitted.items.length));
      expect(fitted.remaining).toBe(count - fitted.items.length);
      expect(bytes(answer(fitted.items, fitted.remaining))).toBeLessThanOrEqual(
        CODE_ANSWER_MAX_BYTES,
      );
      expect(
        bytes(answer(items.slice(0, fitted.items.length + 1), fitted.remaining - 1)),
      ).toBeGreaterThan(CODE_ANSWER_MAX_BYTES);
    },
  );

  it('keeps every item when all of them fit', () => {
    expect(fitAnswerItems(['a', 'b'], answer)).toEqual({ items: ['a', 'b'], remaining: 0 });
  });

  it('keeps one item even when that item alone is over the limit', () => {
    const items = ['x'.repeat(CODE_ANSWER_MAX_BYTES), 'y'];

    expect(fitAnswerItems(items, answer)).toEqual({ items: [items[0]], remaining: 1 });
  });
});
