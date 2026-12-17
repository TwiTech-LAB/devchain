import { describe, expect, it, vi } from 'vitest';
import { computeOperatorRetryTimestamp, OperatorReplayChecker } from '../index';
import type { OperatorReplayCutoffStore, OperatorReplayDecision } from '../index';

const now = 1_000_000;
const accepted = { ok: true };
const clockSkew = (serverTime: number) => ({
  ok: false,
  refusal: { code: 'CLOCK_SKEW', serverTime },
});
const restarted = (serverTime: number, notBefore: number) => ({
  ok: false,
  refusal: { code: 'RESTARTED', serverTime, notBefore },
});
const replay = (serverTime: number) => ({
  ok: false,
  refusal: { code: 'REPLAY_REFUSED', serverTime },
});
const capacity = (serverTime: number) => ({ ok: false, refusal: { code: 'CAPACITY', serverTime } });

function memoryCutoff(initial = 0): OperatorReplayCutoffStore {
  let high = initial;
  return {
    read: () => high,
    raise: (ts) => {
      high = Math.max(high, ts);
    },
  };
}

// Exercise the shared admission logic with an injected clock and store.
describe('OperatorReplayChecker', () => {
  it.each([
    ['older than 120 seconds', now - 120_001, clockSkew(now)],
    ['exactly 120 seconds old', now - 120_000, accepted],
    ['exactly five seconds ahead', now + 5_000, accepted],
    ['more than five seconds ahead', now + 5_001, clockSkew(now)],
    ['not a finite timestamp', Number.NaN, clockSkew(now)],
  ] as const)('checks a timestamp %s', async (_name, ts, expected) => {
    const checker = new OperatorReplayChecker({ now: () => now, cutoffStore: memoryCutoff() });
    expect(await checker.checkAndRecord('a', ts)).toEqual(expected);
  });

  const notBefore = now + 1_000;
  it.each([
    [-1, restarted(now, notBefore)],
    [0, restarted(now, notBefore)],
    [1, accepted],
  ] as const)(
    'checks a timestamp %i ms relative to the persisted cutoff',
    async (offset, expected) => {
      const checker = new OperatorReplayChecker({
        now: () => now,
        cutoffStore: memoryCutoff(notBefore),
      });
      expect(await checker.checkAndRecord('a', notBefore + offset)).toEqual(expected);
    },
  );

  it('refuses a previously admitted request at the future boundary after a restart', async () => {
    const cutoffStore = memoryCutoff();
    const before = new OperatorReplayChecker({ now: () => now, cutoffStore });
    const ts = now + 5_000;
    expect(await before.checkAndRecord('a', ts)).toEqual(accepted);

    const restartedAt = now + 1_000;
    const after = new OperatorReplayChecker({ now: () => restartedAt, cutoffStore });
    expect(await after.checkAndRecord('a', ts)).toEqual(restarted(restartedAt, ts));
  });

  it('refuses an admitted request throughout a restart with a sixty-second clock rollback', async () => {
    const cutoffStore = memoryCutoff();
    const before = new OperatorReplayChecker({ now: () => now, cutoffStore });
    const ts = now + 5_000;
    expect(await before.checkAndRecord('a', ts)).toEqual(accepted);

    let time = now - 60_000;
    const after = new OperatorReplayChecker({ now: () => time, cutoffStore });
    for (; time <= ts + 120_000; time += 1_000) {
      expect(await after.checkAndRecord('a', ts)).toEqual(
        time < ts - 5_000 ? clockSkew(time) : restarted(time, ts),
      );
    }
    time = ts + 120_001;
    expect(await after.checkAndRecord('a', ts)).toEqual(clockSkew(time));
  });

  it('refuses a replay even at capacity and admits new IDs when the recorded timestamp expires', async () => {
    let time = now;
    const checker = new OperatorReplayChecker({
      now: () => time,
      cutoffStore: memoryCutoff(),
      capacity: 1,
    });
    const futureTs = now + 5_000;
    expect(await checker.checkAndRecord('a', futureTs)).toEqual(accepted);
    expect(await checker.checkAndRecord('b', time)).toEqual(capacity(time));
    expect(await checker.checkAndRecord('a', futureTs)).toEqual(replay(time));

    time = futureTs + 120_000;
    expect(await checker.checkAndRecord('b', time)).toEqual(capacity(time));
    expect(await checker.checkAndRecord('a', futureTs)).toEqual(replay(time));

    time++;
    expect(await checker.checkAndRecord('b', time)).toEqual(accepted);
    expect(await checker.checkAndRecord('a', futureTs)).toEqual(clockSkew(time));
  });

  it('admits a reused ID once its previous timestamp has expired', async () => {
    let time = now;
    const checker = new OperatorReplayChecker({ now: () => time, cutoffStore: memoryCutoff() });
    expect(await checker.checkAndRecord('a', time)).toEqual(accepted);
    time += 120_001;
    expect(await checker.checkAndRecord('a', time)).toEqual(accepted);
    expect(await checker.checkAndRecord('a', time)).toEqual(replay(time));
  });

  it('keeps an expired frame outside the window after a clock rollback within one process', async () => {
    let time = now;
    const checker = new OperatorReplayChecker({
      now: () => time,
      cutoffStore: memoryCutoff(),
      capacity: 1,
    });
    expect(await checker.checkAndRecord('a', now)).toEqual(accepted);
    time += 120_001;
    expect(await checker.checkAndRecord('b', time)).toEqual(accepted);
    time = now;
    expect(await checker.checkAndRecord('a', now)).toEqual(clockSkew(now + 120_001));
  });

  it.each([true, false])(
    'waits for durable coverage when the first write succeeds: %s',
    async (succeeds) => {
      let finishWrite!: () => void;
      const firstWrite = new Promise<void>((resolve, reject) => {
        finishWrite = () => (succeeds ? resolve() : reject(new Error('store unavailable')));
      });
      const durable = memoryCutoff();
      const raise = vi.fn(durable.raise).mockImplementationOnce(async (ts) => {
        await firstWrite;
        await durable.raise(ts);
      });
      const checker = new OperatorReplayChecker({
        now: () => now,
        cutoffStore: { read: durable.read, raise },
      });
      const decisions: OperatorReplayDecision[] = [];
      const first = checker
        .checkAndRecord('a', now + 1)
        .then((decision) => decisions.push(decision));
      const second = checker.checkAndRecord('b', now).then((decision) => decisions.push(decision));

      expect(await checker.checkAndRecord('a', now + 1)).toEqual(replay(now));
      expect(raise.mock.calls).toEqual([[now + 1]]);
      expect(durable.read()).toBe(0);
      expect(decisions).toEqual([]);

      finishWrite();
      await Promise.all([first, second]);
      if (succeeds) {
        expect(decisions).toEqual([accepted, accepted]);
        expect(raise.mock.calls).toEqual([[now + 1]]);
        expect(durable.read()).toBe(now + 1);
      } else {
        expect(decisions).toEqual([capacity(now), accepted]);
        expect(raise.mock.calls).toEqual([[now + 1], [now]]);
        expect(durable.read()).toBe(now);
        expect(await checker.checkAndRecord('a', now + 1)).toEqual(replay(now));
      }
    },
  );
});

describe('computeOperatorRetryTimestamp', () => {
  it('calculates the first admissible timestamp for a repeat-safe request after a restart', async () => {
    const serverTime = now + 1;
    const cutoffStore = memoryCutoff(now + 5_000);
    const checker = new OperatorReplayChecker({ now: () => serverTime, cutoffStore });
    const first = await checker.checkAndRecord('first-rid', serverTime);
    if (first.ok || first.refusal.code !== 'RESTARTED') {
      throw new Error('Expected a restart refusal from the new receiver');
    }

    const retryTs = computeOperatorRetryTimestamp(first.refusal);
    expect(retryTs).toBe(now + 5_001);
    expect(await checker.checkAndRecord('fresh-rid', retryTs)).toEqual(accepted);
  });

  it('corrects a helper clock that is ten minutes behind an active receiver', async () => {
    const localNow = now;
    const serverTime = localNow + 600_000;
    const checker = new OperatorReplayChecker({
      now: () => serverTime,
      cutoffStore: memoryCutoff(),
    });
    const first = await checker.checkAndRecord('first-rid', localNow);
    if (first.ok || first.refusal.code !== 'CLOCK_SKEW') {
      throw new Error('Expected a clock skew refusal for the stale timestamp');
    }

    const retryTs = computeOperatorRetryTimestamp(first.refusal);
    expect(retryTs).toBe(serverTime);
    expect(await checker.checkAndRecord('fresh-rid', retryTs)).toEqual(accepted);
  });

  it('uses the adjusted local time when a retry is delayed beyond the cutoff', () => {
    const notBefore = now + 5_000;
    const refusal = { code: 'RESTARTED', serverTime: now, notBefore } as const;
    expect(computeOperatorRetryTimestamp(refusal, notBefore + 2_000)).toBe(notBefore + 2_000);
  });
});
