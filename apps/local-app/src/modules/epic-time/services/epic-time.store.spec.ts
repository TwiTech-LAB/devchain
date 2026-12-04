import { idleThresholdMs } from './epic-time.store';

// The threshold is independent of SQLite and can be verified against explicit change times.
describe('idleThresholdMs', () => {
  const history = [
    { effectiveAtMs: 1_000, timeoutMs: 8_000 },
    { effectiveAtMs: 2_000, timeoutMs: 3_000 },
    { effectiveAtMs: 3_000, timeoutMs: 30_000 },
    { effectiveAtMs: 4_000, timeoutMs: 5_000 },
  ];

  it.each([
    { gap: 'before the first change', start: 1_100, end: 1_900, expected: 8_000 },
    { gap: 'after the shrink', start: 2_000, end: 2_900, expected: 3_000 },
    { gap: 'across the shrink', start: 1_900, end: 2_100, expected: 8_000 },
    { gap: 'across the growth', start: 2_900, end: 3_000, expected: 30_000 },
    { gap: 'across two changes', start: 2_500, end: 4_100, expected: 30_000 },
    { gap: 'before the first entry', start: 0, end: 500, expected: 8_000 },
    { gap: 'starting before the first entry', start: 0, end: 2_100, expected: 8_000 },
  ])('uses the largest timeout in force $gap', ({ start, end, expected }) => {
    expect(idleThresholdMs(history, start, end)).toBe(expected);
  });
});
