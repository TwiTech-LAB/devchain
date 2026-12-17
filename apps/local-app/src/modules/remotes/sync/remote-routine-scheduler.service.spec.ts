import { Test } from '@nestjs/testing';
import { RemoteRoutineScheduler } from './remote-routine-scheduler.service';

describe('RemoteRoutineScheduler', () => {
  let scheduler: RemoteRoutineScheduler;

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(0);
    const module = await Test.createTestingModule({
      providers: [RemoteRoutineScheduler],
    }).compile();
    scheduler = module.get(RemoteRoutineScheduler);
  });

  afterEach(() => {
    scheduler.onApplicationShutdown();
    jest.useRealTimers();
  });

  function target(projectId: string, remoteId = 'vm') {
    const controller = new AbortController();
    return { projectId, remoteId, signal: controller.signal, stop: () => controller.abort() };
  }

  it('keeps the first interval and spreads additions and both operations without moving existing starts', async () => {
    const starts = new Map<string, number[]>();
    const record = (key: string) => {
      starts.set(key, [...(starts.get(key) ?? []), Date.now()]);
    };
    scheduler.track(target('first'), 1000, async () => record('first'));
    await jest.advanceTimersByTimeAsync(1100);
    expect(starts.get('first')).toEqual([1000]);
    scheduler.registerOwnership(1000, async (t) => record('git-' + t.projectId));
    const added = Array.from({ length: 15 }, (_, i) => target(String(i)));
    for (const t of added) scheduler.track(t, 1000, async () => record(t.projectId));
    await jest.advanceTimersByTimeAsync(2000);
    expect(starts.size).toBe(32);
    expect(new Set([...starts.values()].map(([first]) => first % 1000)).size).toBe(32);
    for (const [first, second] of starts.values()) expect(second - first).toBe(1000);
    added[0].stop();
    await jest.advanceTimersByTimeAsync(1000);
    expect(starts.get('first')).toEqual([1000, 2000, 3000, 4000]);
    expect(starts.get('0')).toHaveLength(2);
    expect(starts.get('git-0')).toHaveLength(2);
  });

  it('reserves the fourth read for ownership, coalesces pending rounds, and isolates remotes', async () => {
    const releases: Array<() => void> = [];
    const calls: string[] = [];
    const blocked = async (id: string) => {
      calls.push(id);
      await new Promise<void>((resolve) => releases.push(resolve));
    };
    const targets = Array.from({ length: 6 }, (_, i) => target(String(i)));
    for (const t of targets)
      scheduler.track(t, 1000, async ({ read }) => read(() => blocked(t.projectId)));
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(3);
    const waiting = targets.filter((t) => !calls.includes(t.projectId));
    waiting[0].stop();
    scheduler.registerOwnership(500, async ({ remoteId, read }) => {
      if (remoteId === 'vm') await read(() => blocked('ownership'));
    });
    scheduler.track(target('other', 'other-vm'), 1000, async ({ read }) =>
      read(() => blocked('other')),
    );
    await jest.advanceTimersByTimeAsync(3000);
    expect(calls.slice(3)).toEqual(['ownership', 'other']);
    for (const release of releases.splice(0)) release();
    await jest.advanceTimersByTimeAsync(0);
    expect(calls.filter((id) => id !== 'ownership' && id !== 'other').sort()).toEqual(
      targets
        .filter((t) => !t.signal.aborted)
        .map((t) => t.projectId)
        .sort(),
    );
    scheduler.onApplicationShutdown();
    for (const release of releases) release();
    await jest.advanceTimersByTimeAsync(2000);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('bounds simultaneous preparation after a backlog, then lets other projects pass local waits', async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let preparing = 0,
      peak = 0,
      started = 0;
    for (let i = 0; i < 16; i++) {
      scheduler.track(target(String(i)), 1000, async ({ read, check }) => {
        peak = Math.max(peak, ++preparing);
        await wait;
        preparing--;
        check();
        await read(async () => {
          started++;
        });
      });
    }
    await jest.advanceTimersByTimeAsync(1000);
    release();
    await jest.advanceTimersByTimeAsync(50);
    expect(peak).toBeLessThanOrEqual(3);
    expect(started).toBe(16);
  });

  it('frees capacity for other projects during local work and after rejected reads', async () => {
    const releases: Array<() => void> = [];
    const calls: string[] = [];
    for (let i = 0; i < 6; i++) {
      const t = target(String(i));
      scheduler.track(t, 1000, async ({ read }) => {
        await read(async () => {
          calls.push(t.projectId);
          if (calls.length <= 3) throw new Error('offline');
        });
        await new Promise<void>((resolve) => releases.push(resolve));
      });
    }
    await jest.advanceTimersByTimeAsync(1000);
    expect(new Set(calls).size).toBe(6);
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(9);
    for (const release of releases) release();
  });
});
