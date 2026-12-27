import { randomUUID } from 'node:crypto';
import { NotFoundError, ProjectRemoteError } from '../../../common/errors/error-types';
import type { ProjectChangeInput } from '../../project-changes/project-change-entry';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import type { ProjectChangeLookup } from '../../project-changes/project-change-lookup';
import {
  ProjectChangesReadService,
  type ProjectChangesPage,
  type ProjectChangesReset,
} from '../../project-changes/project-changes-read.service';
import type { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import {
  FOLD_MS,
  MAX_FOLD_MS,
  MAX_PARKED_READS,
  ProjectChangesWaitService,
} from './project-changes-wait.service';
import { ProjectQuietNotices } from '../../project-changes/project-quiet-notices';
import { ProjectChangesService } from './project-changes.service';

const P = randomUUID();
const TRACK = randomUUID();
const WAIT_MS = 25_000;
const UNCHANGED = { outcome: 'unchanged' };

const created = (trackId: string | null = null): ProjectChangeInput => ({
  kind: 'epic',
  code: 'created',
  trackId,
  ref: randomUUID(),
});

// Layer: backend unit with fake timers. The journal and both reads are real. Only the rows and
// the owner of the project are fakes. The integration spec beside this one uses the real ones.
describe('ProjectChangesWaitService', () => {
  let journal: ProjectChangeJournal;
  let reads: ProjectChangesService;
  let service: ProjectChangesWaitService;
  let getProject: jest.Mock;
  let getRemoteOwner: jest.Mock;
  let readCount: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    journal = new ProjectChangeJournal();
    const lookup: ProjectChangeLookup = {
      statusLabels: async () => new Map(),
      epicTitles: async () => new Map(),
      agentNames: async () => new Map(),
      foreignIds: async () => new Set(),
      hasTrack: async () => true,
    };
    getProject = jest.fn(async () => ({ id: P }));
    getRemoteOwner = jest.fn(() => null);
    const feed = new ProjectChangesReadService(journal, lookup);
    reads = new ProjectChangesService(
      { getProject, isProjectAbandoned: async () => false },
      { getRemoteOwner } as unknown as ProjectWriteGate,
      feed,
    );
    readCount = jest.spyOn(reads, 'read');
    service = new ProjectChangesWaitService(reads, feed, journal);
  });

  afterEach(() => {
    // Every test releases what it parks, whatever the exit path was.
    expect(service.stats.parked).toBe(0);
    expect(journal.listenerCount(P)).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });

  const append = (...inputs: ProjectChangeInput[]) =>
    inputs.forEach((input) => journal.append(P, input));

  async function start(track?: string): Promise<string> {
    const { cursor } = (await reads.read(P, { track })) as ProjectChangesReset;
    readCount.mockClear();
    return cursor;
  }

  /** Starts a read and records how it ended and after how much time. */
  async function wait(
    after: string,
    { track, waitMs = WAIT_MS, hasPermit = true }: WaitOptions = {},
  ) {
    const from = Date.now();
    const call: Call = { settled: false };
    const settle = (result: Partial<Call>) =>
      Object.assign(call, result, { settled: true, at: Date.now(), ms: Date.now() - from });
    void service.readOrWait(P, { after, track }, waitMs, hasPermit).then(
      (result) => settle({ result }),
      (error: unknown) => settle({ error }),
    );
    await jest.advanceTimersByTimeAsync(0);
    return call;
  }

  it('answers at once when something is after the cursor, and with no wait', async () => {
    const after = await start();
    expect(await wait(after, { waitMs: 0 })).toMatchObject({ result: UNCHANGED });

    append(created());
    expect(await wait(after)).toMatchObject({ result: { outcome: 'changes' } });
    expect(service.stats.parkedPeak).toBe(0);
  });

  it('refuses to park without a permit, but gives a change as a normal answer', async () => {
    const after = await start();
    for (let i = 0; i < 20; i++) {
      const { result } = await wait(after, { hasPermit: false });
      const { retryAfterMs, ...rest } = result as { retryAfterMs: number };
      expect(rest).toEqual({ ...UNCHANGED, waited: false });
      expect(Number.isInteger(retryAfterMs)).toBe(true);
      expect(retryAfterMs).toBeGreaterThanOrEqual(5_000);
      expect(retryAfterMs).toBeLessThanOrEqual(15_000);
    }
    const { result } = await wait(after, { hasPermit: false, waitMs: 0 });
    expect(result).toEqual(UNCHANGED);

    append(created());
    const changed = (await wait(after, { hasPermit: false })).result;
    expect(changed).toMatchObject({ outcome: 'changes' });
    expect(changed).not.toHaveProperty('waited');
    expect(service.stats.parkedPeak).toBe(0);
  });

  it('answers after the fold window of one change', async () => {
    const call = await wait(await start());
    await jest.advanceTimersByTimeAsync(5_000);
    append(created());

    await jest.advanceTimersByTimeAsync(249);
    expect(call.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(101);

    expect(call.result).toMatchObject({ outcome: 'changes', groups: [{ kind: 'epic' }] });
    expect(service.stats).toEqual({ parked: 0, parkedPeak: 1, wakes: 1, deadlineReleases: 0 });
  });

  it('answers unchanged at the deadline when nothing arrives', async () => {
    const call = await wait(await start());

    await jest.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(call.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(call).toMatchObject({ result: UNCHANGED, ms: WAIT_MS });
    expect(service.stats).toEqual({ parked: 0, parkedPeak: 1, wakes: 0, deadlineReleases: 1 });
  });

  it('does not exceed the deadline for a fold window', async () => {
    const call = await wait(await start());
    await jest.advanceTimersByTimeAsync(WAIT_MS - 100);
    append(created());
    await jest.advanceTimersByTimeAsync(100);

    expect(call).toMatchObject({ result: { outcome: 'changes' }, ms: WAIT_MS });
    expect(service.stats).toMatchObject({ wakes: 1, deadlineReleases: 0 });
  });

  it('answers each read of a burst within 1 s and gives every entry once (W4b)', async () => {
    let after = await start();
    const inputs = Array.from({ length: 248 }, () => created());
    const seen: string[] = [];
    const appendedAt: number[] = [];
    let call = await wait(after);
    let firstAnswerMs: number | undefined;
    const collect = async () => {
      while (call.settled) {
        const result = call.result as ProjectChangesPage;
        if (result.outcome !== 'changes') return;
        firstAnswerMs ??= call.ms;
        // From the first entry that no read gave before, or from the start of a later read.
        const visibleAt = Math.max(appendedAt[seen.length], call.at! - call.ms!);
        expect(call.at! - visibleAt).toBeLessThanOrEqual(1_000);
        seen.push(...result.groups.flatMap((group) => ('ref' in group && group.ref) || []));
        after = result.cursor;
        call = await wait(after);
      }
    };
    for (const input of inputs) {
      append(input);
      appendedAt.push(Date.now());
      await jest.advanceTimersByTimeAsync(20);
      await collect();
    }
    await jest.advanceTimersByTimeAsync(MAX_FOLD_MS);
    await collect();
    await jest.advanceTimersByTimeAsync(WAIT_MS);

    // Literal limits of the contract: a changed constant must fail here.
    expect(firstAnswerMs).toBeGreaterThan(250);
    expect(firstAnswerMs).toBeLessThanOrEqual(1_000);
    expect(seen).toEqual(inputs.map(({ ref }) => ref));
    expect(call.result).toEqual(UNCHANGED);
  });

  it('keeps a filtered read parked over the changes of other tracks', async () => {
    const after = await start('main');
    const call = await wait(after, { track: 'main' });
    for (let i = 0; i < 100; i++) {
      append(created(TRACK));
      await jest.advanceTimersByTimeAsync(WAIT_MS / 100 - 1);
    }
    expect(call.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(100);

    const result = call.result as ProjectChangesPage;
    expect(call.ms).toBe(WAIT_MS);
    expect(result).toMatchObject({ outcome: 'changes', groups: [], hasMore: false });
    expect(await reads.read(P, { after: result.cursor, track: 'main' })).toEqual(UNCHANGED);
    // The first read and the answer, and the one of this test.
    expect(readCount).toHaveBeenCalledTimes(3);
    expect(service.stats).toMatchObject({ wakes: 0, deadlineReleases: 1 });
  });

  it('wakes a filtered read for its own change behind the changes of other tracks', async () => {
    const call = await wait(await start('main'), { track: 'main' });
    append(created(TRACK), created(TRACK));
    await jest.advanceTimersByTimeAsync(MAX_FOLD_MS);
    expect(call.settled).toBe(false);

    const own = created();
    append(own);
    await jest.advanceTimersByTimeAsync(FOLD_MS);
    expect(call.result).toMatchObject({ outcome: 'changes', groups: [{ ref: own.ref }] });
  });

  it('resets a filtered read as soon as its cursor is evicted', async () => {
    const call = await wait(await start('main'), { track: 'main' });
    for (let i = 0; i < 3_000; i++) journal.append(P, created(TRACK));
    await jest.advanceTimersByTimeAsync(FOLD_MS);
    expect(call.result).toMatchObject({ outcome: 'reset', reason: 'evicted' });
  });

  it('returns a change from between the first read and the registration', async () => {
    const after = await start();
    const read = ProjectChangesService.prototype.read.bind(reads);
    readCount.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      append(created());
      return result;
    });

    const call = await wait(after);

    expect(readCount).toHaveBeenCalledTimes(2);
    expect(call).toMatchObject({ result: { outcome: 'changes' }, ms: 0 });
  });

  it('returns a change from the same tick as the registration', async () => {
    const after = await start();
    const subscribe = journal.subscribe.bind(journal);
    jest.spyOn(journal, 'subscribe').mockImplementationOnce((projectId, listener) => {
      subscribe(projectId, listener);
      append(created());
    });

    const call = await wait(after);
    await jest.advanceTimersByTimeAsync(FOLD_MS);

    expect(call.result).toMatchObject({ outcome: 'changes' });
    expect(call.ms).toBeLessThanOrEqual(FOLD_MS);
  });

  describe('after a change of the project itself', () => {
    it('gives the reset of a new generation', async () => {
      const call = await wait(await start());
      journal.replaceGeneration(P, 'continuity_lost');
      await jest.advanceTimersByTimeAsync(FOLD_MS);
      expect(call.result).toMatchObject({ outcome: 'reset', reason: 'continuity_lost' });
    });

    it('reports a deleted project and starts no journal for it', async () => {
      const after = await start();
      const call = await wait(after);
      const { generation } = journal.readAfter(P, null, 0);
      const readAfter = jest.spyOn(journal, 'readAfter');
      getProject.mockRejectedValue(new NotFoundError('Project', P));
      journal.forget(P);
      await jest.advanceTimersByTimeAsync(FOLD_MS);

      expect(call.error).toBeInstanceOf(NotFoundError);
      expect(journal.hasGeneration(P, generation)).toBe(false);
      expect(readAfter).not.toHaveBeenCalled();
    });

    it('reports a project that moved, also when nothing woke the read', async () => {
      const call = await wait(await start());
      getRemoteOwner.mockReturnValue({ state: 'remote', remoteId: 'vm', remoteName: 'VM' });
      await jest.advanceTimersByTimeAsync(WAIT_MS);
      expect(call.error).toBeInstanceOf(ProjectRemoteError);
    });
  });

  it('parks nothing when a read or the check of the cursor fails', async () => {
    const after = await start();
    getProject.mockRejectedValueOnce(new Error('first'));
    expect((await wait(after)).error).toEqual(new Error('first'));

    jest.spyOn(journal, 'hasGeneration').mockImplementationOnce(() => {
      throw new Error('check');
    });
    expect((await wait(after)).error).toEqual(new Error('check'));
  });

  it('answers one read over the cap at once and frees each place again', async () => {
    const after = await start();
    const calls = [];
    for (let i = 0; i < MAX_PARKED_READS; i++) calls.push(await wait(after));

    expect(await wait(after)).toMatchObject({ result: { ...UNCHANGED, waited: false }, ms: 0 });
    expect(calls.every(({ settled }) => !settled)).toBe(true);

    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(calls.map(({ result }) => result)).toEqual(calls.map(() => UNCHANGED));
    const next = await wait(after);
    expect(next.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(WAIT_MS);
    expect(service.stats).toMatchObject({ parkedPeak: MAX_PARKED_READS, deadlineReleases: 9 });
  });

  it('costs one pass over the listeners and no timer for each append', async () => {
    const after = await start();
    const calls = [];
    for (let i = 0; i < MAX_PARKED_READS; i++) calls.push(await wait(after));
    const timers = jest.spyOn(global, 'setTimeout');

    for (let i = 0; i < 1_000; i++) journal.append(P, created());

    expect(journal.visits.notifyPasses).toBe(1_000);
    expect(timers).toHaveBeenCalledTimes(MAX_PARKED_READS);
    expect(jest.getTimerCount()).toBe(2 * MAX_PARKED_READS);
    await jest.advanceTimersByTimeAsync(FOLD_MS);
    expect(calls.every(({ settled }) => settled)).toBe(true);
    expect(service.stats.wakes).toBe(MAX_PARKED_READS);
  });

  describe('reader loops on a simulated clock', () => {
    const MINUTE = 60_000;
    const projects = (count: number) => Array.from({ length: count }, () => randomUUID());
    const readOf = (id: string, after?: string) => service.readOrWait(id, { after }, 0, true);
    const bootstrap = async (id: string) => ((await readOf(id)) as ProjectChangesReset).cursor;
    const refsOf = (page: ProjectChangesPage) =>
      page.groups.flatMap((group) => ('ref' in group && group.ref) || []);

    /** Reads to the head at once. A reset fails, because no caller expects one. */
    async function drain(id: string, after: string) {
      const refs: string[] = [];
      for (;;) {
        const result = await readOf(id, after);
        if (result.outcome === 'unchanged') return { refs, after };
        if (result.outcome !== 'changes') throw new Error(`Unexpected ${JSON.stringify(result)}`);
        refs.push(...refsOf(result));
        after = result.cursor;
      }
    }

    /** A client that waits again and again, and pauses as the answer or `pauseAfter` tells it. */
    async function idleLoop(
      durationMs: number,
      { hasPermit = true, pauseAfter = () => 0 }: IdleLoopOptions = {},
    ) {
      const after = await start();
      const end = Date.now() + durationMs;
      const startedAt: number[] = [];
      const pauses: number[] = [];
      while (Date.now() < end) {
        startedAt.push(Date.now());
        const call = await wait(after, { hasPermit });
        if (!call.settled) await jest.advanceTimersByTimeAsync(WAIT_MS);
        expect(call.result).toMatchObject(UNCHANGED);
        const { retryAfterMs } = call.result as { retryAfterMs?: number };
        const pause = retryAfterMs ?? pauseAfter(startedAt.length);
        pauses.push(pause);
        await jest.advanceTimersByTimeAsync(pause);
      }
      return { startedAt, pauses };
    }

    it('needs 144 calls for an idle hour, and fewer when the client backs off', async () => {
      const steady = await idleLoop(60 * MINUTE);
      expect(steady.startedAt).toHaveLength(144);
      // The first read of each wait and its answer. Nothing polls in between.
      expect(readCount).toHaveBeenCalledTimes(288);

      // 10 s is the middle of the 5 to 15 s that a refusal asks for.
      const backedOff = await idleLoop(60 * MINUTE, {
        pauseAfter: (calls) => (calls < 3 ? 0 : 10_000),
      });
      expect(backedOff.startedAt).toHaveLength(104);
    });

    it('sees no refused client again before its retry time', async () => {
      const { startedAt, pauses } = await idleLoop(10 * MINUTE, { hasPermit: false });
      const gaps = startedAt.slice(1).map((at, index) => at - startedAt[index]);
      expect(gaps).toEqual(pauses.slice(0, -1));
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(5_000);
      expect(startedAt.length).toBeLessThanOrEqual(120);
      expect(readCount).toHaveBeenCalledTimes(startedAt.length);
    });

    it('gives a slow reader of 10,000 changes pages or a reset and leaves 19 others whole', async () => {
      const [noisy, ...others] = projects(20);
      const cursors = new Map<string, string>();
      for (const id of [noisy, ...others]) cursors.set(id, await bootstrap(id));
      const outcomes = new Set<string>();
      for (let minute = 0; minute < 10; minute++) {
        const own = new Map(others.map((id) => [id, created()]));
        for (let i = 0; i < 1_000; i++) {
          expect(journal.append(noisy, created())).not.toBeNull();
          if (i === 500) own.forEach((input, id) => journal.append(id, input));
        }
        await jest.advanceTimersByTimeAsync(MINUTE);
        const result = await readOf(noisy, cursors.get(noisy)!);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6 * 1024);
        if (result.outcome === 'reset') expect(result.reason).toBe('evicted');
        else expect(result).toMatchObject({ outcome: 'changes', hasMore: true });
        outcomes.add(result.outcome);
        cursors.set(noisy, (result as ProjectChangesPage).cursor);
        for (const id of others) {
          const { refs, after } = await drain(id, cursors.get(id)!);
          expect(refs).toEqual([own.get(id)!.ref]);
          cursors.set(id, after);
        }
      }
      expect(outcomes).toEqual(new Set(['changes', 'reset']));
    });

    it('serves 20 active projects with waits and 300 small ones without a reset', async () => {
      const [quiet, ...active] = projects(21);
      const small = projects(300);
      const quietStart = await bootstrap(quiet);
      const cursors = new Map<string, string>();
      for (const id of active) cursors.set(id, await bootstrap(id));
      const seen = new Map<string, string[]>(active.map((id) => [id, []]));
      const sent = new Map<string, string[]>(active.map((id) => [id, []]));
      const smallStarts = await Promise.all(small.map(bootstrap));
      const rounds = 20;
      let refused = 0;
      for (let round = 0; round < rounds; round++) {
        const calls = active.map((id) =>
          service.readOrWait(id, { after: cursors.get(id) }, WAIT_MS, true),
        );
        await jest.advanceTimersByTimeAsync(0);
        expect(service.stats.parked).toBe(MAX_PARKED_READS);
        for (let i = 0; i < 5; i++) {
          for (const id of active) {
            const input = created();
            expect(journal.append(id, input)).not.toBeNull();
            sent.get(id)!.push(input.ref!);
          }
        }
        for (const id of small.slice(round * 15, round * 15 + 15)) {
          expect(journal.append(id, created())).toBe(1);
        }
        await jest.advanceTimersByTimeAsync(FOLD_MS);
        for (const [index, result] of (await Promise.all(calls)).entries()) {
          const id = active[index];
          if (result.outcome === 'unchanged') refused++;
          else seen.get(id)!.push(...refsOf(result as ProjectChangesPage));
          if ('cursor' in result) cursors.set(id, result.cursor);
          // Every reader, also a refused one, is level again before the next round.
          const next = await drain(id, cursors.get(id)!);
          seen.get(id)!.push(...next.refs);
          cursors.set(id, next.after);
        }
      }
      expect(refused).toBe(rounds * (active.length - MAX_PARKED_READS));
      expect(seen).toEqual(sent);
      for (const [index, id] of small.entries()) {
        expect((await drain(id, smallStarts[index])).refs).toHaveLength(1);
      }
      expect((await drain(quiet, quietStart)).refs).toEqual([]);
    });
  });

  describe('quiet notice', () => {
    const HOUR = 60 * 60_000;
    let notices: ProjectQuietNotices;
    let after: string;

    beforeEach(async () => {
      notices = new ProjectQuietNotices(journal);
      notices.onModuleInit();
      append(created());
      after = await start();
    });
    afterEach(() => notices.onModuleDestroy());

    const expectNotice = (result: unknown) =>
      expect(result).toMatchObject({
        outcome: 'changes',
        hasMore: false,
        groups: [{ kind: 'quiet', minutes: 60 }],
      });

    it('wakes the one wait of a series that is open after 60 minutes of silence', async () => {
      const from = Date.now();
      // Keeps the threshold away from a deadline: it falls 15 s into the last wait.
      await jest.advanceTimersByTimeAsync(10_000);
      let call = await wait(after);
      for (let calls = 1; ; calls++) {
        await jest.advanceTimersByTimeAsync(WAIT_MS);
        if ((call.result as ProjectChangesPage).outcome === 'changes') {
          expect(calls).toBe(HOUR / WAIT_MS);
          break;
        }
        expect(call).toMatchObject({ result: UNCHANGED, ms: WAIT_MS });
        expect(Date.now() - from).toBeLessThanOrEqual(HOUR);
        call = await wait(after);
      }
      expectNotice(call.result);
      expect(call.at! - from).toBe(HOUR + FOLD_MS);

      // One notice for the hour: the next wait ends at its deadline.
      const next = await wait((call.result as ProjectChangesPage).cursor);
      await jest.advanceTimersByTimeAsync(WAIT_MS);
      expect(next.result).toEqual(UNCHANGED);
    });

    it('wakes a wait that starts right before the threshold', async () => {
      await jest.advanceTimersByTimeAsync(HOUR - 1_000);
      const call = await wait(after);
      expect(call.settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1_000 + FOLD_MS);
      expectNotice(call.result);
    });

    it('gives the notice to a reader that never waits on its next read', async () => {
      for (let minute = 10; minute < 60; minute += 10) {
        await jest.advanceTimersByTimeAsync(HOUR / 6);
        expect((await wait(after, { waitMs: 0 })).result).toEqual(UNCHANGED);
      }
      await jest.advanceTimersByTimeAsync(HOUR / 6);
      expectNotice((await wait(after, { waitMs: 0 })).result);
    });
  });

  it('releases every parked read at shutdown and parks no more', async () => {
    const after = await start();
    const calls = [await wait(after), await wait(after)];

    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(0);

    expect(calls.map(({ result }) => result)).toEqual([UNCHANGED, UNCHANGED]);
    expect(await wait(after)).toMatchObject({ result: { ...UNCHANGED, waited: false } });
  });
});

interface WaitOptions {
  track?: string;
  waitMs?: number;
  hasPermit?: boolean;
}

interface Call {
  settled: boolean;
  result?: unknown;
  error?: unknown;
  ms?: number;
  /** The time of the answer. */
  at?: number;
}

interface IdleLoopOptions {
  hasPermit?: boolean;
  /** The pause after an idle answer, by the number of calls so far. */
  pauseAfter?: (calls: number) => number;
}
