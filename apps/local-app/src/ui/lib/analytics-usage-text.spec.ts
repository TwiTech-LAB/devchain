import { limitationSentence } from './analytics-usage-text';
import { partialSentences } from '@/ui/components/session-reader/NativeChildrenHint';

describe('sub-agent gap sentences', () => {
  // Analytics keeps the last captured usage of a missing sub-agent; the live Session view
  // counts only the sub-agents it can read.
  it.each(['child_unreadable', 'child_unlocated'])(
    'says which usage each view includes for %s',
    (code) => {
      expect(limitationSentence(code)).toContain(
        'Only previously captured usage is included for that sub-agent.',
      );
      const [session] = partialSentences({
        count: 1,
        state: 'partial',
        limitations: [code],
        models: [],
      });
      expect(session).toMatch(/; its usage is not included\.$/);
    },
  );

  it('says that a parent without reported usage of its own still counts its sub-agents', () => {
    expect(limitationSentence('own_usage_pending')).toBe(
      'The session made calls with no reported usage. Its sub-agent usage is included; its own usage counts when the provider reports it.',
    );
  });

  it('describes the sub-agent rule of an adopted run', () => {
    expect(limitationSentence('adopted_running')).toBe(
      "An adopted run: the parent's whole source was counted at the first capture. Sub-agent usage present at that capture counts as earlier work.",
    );
  });
});
