import { writeFileSync } from 'node:fs';
import type { ProjectChangeEntry, ProjectChangeInput } from './project-change-entry';
import {
  EMPTY_JOURNAL_IDLE_MS,
  estimateEntryBytes,
  MAX_JOURNAL_BYTES,
  MAX_PROJECT_BYTES,
  MAX_PROJECT_ENTRIES,
  MAX_SCAN,
  ProjectChangeJournal,
  QUIET_AFTER_MS,
  QUIET_READER_WINDOW_MS,
  QUIET_TICK_MS,
} from './project-change-journal';
import { ProjectQuietNotices } from './project-quiet-notices';

const A = 'project-a';
const B = 'project-b';

const created = (ref: string, key?: string): ProjectChangeInput => ({
  kind: 'epic',
  code: 'created',
  trackId: null,
  ref,
  ...(key && { key }),
});

const moved = (before: string, after: string): ProjectChangeInput => ({
  kind: 'epic',
  code: 'updated',
  trackId: null,
  ref: 'epic',
  changes: { status: { before, after }, assignee: { before: 'agent', after: 'agent' } },
});

/** The state of the project and its retained entries, read through the public reads. */
function retained(journal: ProjectChangeJournal, projectId: string) {
  const { generation, reason, head, floor } = journal.readAfter(projectId, null, 0);
  const entries: ProjectChangeEntry[] = [];
  for (let seq = floor; seq < head; seq += MAX_SCAN) {
    entries.push(...journal.readAfter(projectId, generation, seq).entries);
  }
  return { generation, reason, head, floor, entries };
}

function appendBytes(journal: ProjectChangeJournal, projectId: string, total: number): void {
  // Wide IDs reach the byte bounds before the entry count bound.
  for (let bytes = 0, i = 0; bytes < total; i++) {
    const input = created(`${projectId}-${i}-`.padEnd(700, 'x'));
    journal.append(projectId, input);
    bytes += estimateEntryBytes(input);
  }
}

const projectIds = (count: number) => Array.from({ length: count }, (_, i) => `project-${i}`);

const estimate = (entries: ProjectChangeEntry[]) =>
  entries.reduce((sum, entry) => sum + estimateEntryBytes(entry), 0);

// Layer: backend unit. The journal is synchronous in-memory state with no collaborators.
describe('ProjectChangeJournal', () => {
  let journal: ProjectChangeJournal;

  beforeEach(() => {
    journal = new ProjectChangeJournal();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('append', () => {
    it('assigns seq in call order for each project', () => {
      const seqs = [A, A, B, A].map((project, i) => journal.append(project, created(`e${i}`)));

      expect(seqs).toEqual([1, 2, 1, 3]);
      expect(retained(journal, A).entries.map(({ seq, ref }) => [seq, ref])).toEqual([
        [1, 'e0'],
        [2, 'e1'],
        [3, 'e3'],
      ]);
    });

    it('gives no seq to an entry whose pairs are all equal', () => {
      expect(journal.append(A, moved('todo', 'todo'))).toBeNull();
      expect(journal.append(A, { ...moved('todo', 'todo'), counters: { edits: 0 } })).toBeNull();
      expect(journal.append(A, { ...moved('todo', 'todo'), changes: {} })).toBeNull();
      expect(journal.append(A, moved('todo', 'done'))).toBe(1);
    });

    it('counts a positive counter as a change and keeps only the pairs that differ', () => {
      journal.append(A, { ...moved('todo', 'todo'), counters: { edits: 1 } });
      journal.append(A, moved('todo', 'done'));

      const [edited, move] = retained(journal, A).entries;
      expect(edited).toMatchObject({ counters: { edits: 1 } });
      expect(edited).not.toHaveProperty('changes');
      expect(move.changes).toEqual({ status: { before: 'todo', after: 'done' } });
    });

    it('drops a key that is retained and accepts it again after its entry is evicted', () => {
      expect(journal.append(A, created('first', 'turn-1'))).toBe(1);
      expect(journal.append(A, created('second', 'turn-1'))).toBeNull();
      expect(journal.append(B, created('other', 'turn-1'))).toBe(1);

      for (let i = 0; i < MAX_PROJECT_ENTRIES; i++) journal.append(A, created(`e${i}`));

      expect(journal.append(A, created('third', 'turn-1'))).toBe(MAX_PROJECT_ENTRIES + 2);
    });

    it('stores a copy of the known fields only', () => {
      const wide = {
        ...moved('todo', 'done'),
        title: 'SECRET',
        related: { agentId: 'agent', text: 'SECRET' },
        counters: { edits: 1, note: 'SECRET' },
        changes: {
          status: { before: 'todo', after: 'done', label: 'SECRET' },
          title: { before: 'SECRET', after: 'SECRET 2' },
        },
      };
      journal.append(A, wide);
      wide.changes.status.after = 'mutated';

      const { entries } = retained(journal, A);
      expect(JSON.stringify(entries)).not.toContain('SECRET');
      expect(entries).toEqual([
        {
          seq: 1,
          at: expect.any(Number),
          kind: 'epic',
          code: 'updated',
          trackId: null,
          ref: 'epic',
          changes: { status: { before: 'todo', after: 'done' } },
          counters: { edits: 1 },
          related: { agentId: 'agent' },
        },
      ]);
    });

    it('contains an internal failure and restarts only that project', () => {
      const broken: ProjectChangeInput = {
        ...created('broken'),
        get ref(): string {
          throw new Error('injected');
        },
      };
      journal.append(A, created('a1'));
      journal.append(B, created('b1'));
      const before = { a: retained(journal, A), b: retained(journal, B) };

      expect(journal.append(A, broken)).toBeNull();

      const after = retained(journal, A);
      expect(after.generation).not.toBe(before.a.generation);
      expect(after).toMatchObject({ reason: 'continuity_lost', head: 0, floor: 0, entries: [] });
      expect(retained(journal, B)).toEqual(before.b);
      expect(journal.append(A, created('a2'))).toBe(1);
    });
  });

  describe('bounds', () => {
    it('evicts only the oldest entries of the project that is over its entry limit', () => {
      journal.append(B, created('quiet'));
      const quiet = retained(journal, B);

      for (let i = 1; i <= 10_000; i++) journal.append(A, created(`e${i}`));

      const noisy = retained(journal, A);
      expect(noisy.head).toBe(10_000);
      expect(noisy.entries.length).toBeLessThanOrEqual(MAX_PROJECT_ENTRIES);
      expect(noisy.floor).toBe(10_000 - noisy.entries.length);
      expect(noisy.entries[0].ref).toBe(`e${noisy.floor + 1}`);
      expect(retained(journal, B)).toEqual(quiet);
    });

    it.each([
      [17, 32],
      [300, 512],
    ])('shares the budget when %i projects each append 1 MiB', (count, slots) => {
      const projects = projectIds(count);
      const share = MAX_JOURNAL_BYTES / slots;
      const generations = projects.map((id) => journal.readAfter(id, null, 0).generation);

      for (const id of projects) appendBytes(journal, id, MAX_PROJECT_BYTES);

      let total = 0;
      projects.forEach((id, i) => {
        const { generation, reason, entries, floor } = retained(journal, id);
        const bytes = estimate(entries);
        total += bytes;
        expect({ generation, reason }).toEqual({ generation: generations[i], reason: 'restart' });
        expect(floor).toBeGreaterThan(0);
        expect(bytes).toBeLessThanOrEqual(share);
        // A project keeps its share: at most one entry of it stays unused.
        expect(bytes).toBeGreaterThan(share - 2_000);
      });
      expect(total).toBeLessThanOrEqual(MAX_JOURNAL_BYTES);
    });

    it('starts a new generation when an entry is larger than the share of the project', () => {
      journal.append(A, created('a1'));
      const { generation } = retained(journal, A);

      expect(journal.append(A, created('x'.repeat(MAX_PROJECT_BYTES)))).toBeNull();

      const after = retained(journal, A);
      expect(after).toMatchObject({ reason: 'continuity_lost', head: 0, entries: [] });
      expect(after.generation).not.toBe(generation);
    });

    it('brings every project to its new share before that project appends again', () => {
      for (let i = 0; i < 1_550; i++) journal.append(A, created(`${i}`.padStart(36, '0')));
      const before = retained(journal, A);
      expect(before.floor).toBe(0);
      expect(estimate(before.entries)).toBeGreaterThan(MAX_JOURNAL_BYTES / 32);

      const others = projectIds(19);
      for (const id of others) journal.append(id, created('only'));

      const after = retained(journal, A);
      expect(estimate(after.entries)).toBeLessThanOrEqual(MAX_JOURNAL_BYTES / 32);
      expect(after.floor).toBeGreaterThan(0);
      expect(after).toMatchObject({ generation: before.generation, head: before.head });
      expect(after.entries).toEqual(before.entries.slice(after.floor));
      for (const id of others) {
        expect(retained(journal, id)).toMatchObject({ floor: 0, entries: [{ ref: 'only' }] });
      }
    });

    it('returns the bytes of removed projects to the others', () => {
      const [first, ...others] = projectIds(17);
      for (const id of [first, ...others]) appendBytes(journal, id, MAX_PROJECT_BYTES);
      others.slice(0, 4).forEach((id) => journal.forget(id));
      others.slice(4, 9).forEach((id) => journal.replaceGeneration(id, 'owner_changed'));

      const { floor } = retained(journal, first);
      journal.append(first, created('next'));
      expect(retained(journal, first).floor).toBe(floor);

      appendBytes(journal, first, MAX_PROJECT_BYTES);
      const bytes = estimate(retained(journal, first).entries);
      expect(bytes).toBeLessThanOrEqual(MAX_PROJECT_BYTES);
      expect(bytes).toBeGreaterThan(MAX_PROJECT_BYTES - 2_000);
    });

    it('visits few journals when many projects start to hold entries', () => {
      const projects = projectIds(300);

      const seqs = projects.map((id) => journal.append(id, created('only')));

      expect(journal.visits.journals).toBeLessThanOrEqual(1_200);
      expect(seqs).toEqual(projects.map(() => 1));
      for (const id of projects) {
        expect(retained(journal, id)).toMatchObject({ reason: 'restart', floor: 0, head: 1 });
      }
    });

    it('does not repeat the trim pass when one project leaves and returns', () => {
      const projects = projectIds(17);
      for (const id of projects) appendBytes(journal, id, MAX_PROJECT_BYTES);

      for (let i = 0; i < 50; i++) {
        journal.replaceGeneration(projects[16], 'owner_changed');
        journal.append(projects[0], created('between'));
        appendBytes(journal, projects[16], MAX_PROJECT_BYTES);
      }

      expect(journal.visits.trimPasses).toBeGreaterThan(0);
      expect(journal.visits.trimPasses).toBeLessThanOrEqual(2);
    });

    it('tracks the bytes of the retained entries through every kind of change', () => {
      const projects = projectIds(40);
      let evicted = false;
      for (let step = 0; step < 800; step++) {
        const id = projects[(step * 7) % (step < 600 ? 40 : 6)];
        if (step % 31 === 0) journal.replaceGeneration(id, 'owner_changed');
        else if (step % 37 === 0) journal.forget(id);
        // The large entries are over the smallest share: a trim empties their project.
        else journal.append(id, created('x'.repeat(step % 5 === 0 ? 300_000 : 60_000)));

        expect(journal.bytes).toBeLessThanOrEqual(MAX_JOURNAL_BYTES);
        if (step % 100 === 99) {
          const all = projects.map((project) => retained(journal, project));
          evicted ||= all.some(({ floor }) => floor > 0);
          expect(journal.bytes).toBe(all.reduce((sum, { entries }) => sum + estimate(entries), 0));
        }
      }
      expect(evicted).toBe(true);
    });

    it('prunes an empty journal after it was idle, but not one that holds entries', () => {
      jest.useFakeTimers();
      const empty = retained(journal, A).generation;
      journal.append(B, created('b1'));
      const holding = retained(journal, B);

      jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS);
      journal.append('project-c', created('c1'));

      expect(retained(journal, B)).toEqual(holding);
      expect(retained(journal, 'project-c').reason).toBe('continuity_lost');
      const next = retained(journal, A);
      expect(next.generation).not.toBe(empty);
      // The earlier position can come from this process, so a restart is not certain.
      expect(next.reason).toBe('continuity_lost');
    });

    it.each<[string, (journal: ProjectChangeJournal, projectId: string) => unknown]>([
      ['a new generation', (j, id) => j.replaceGeneration(id, 'owner_changed')],
      ['a first read', (j, id) => j.readAfter(id, null, 0)],
    ])('keeps no old empty journals when each one starts with %s', (_name, start) => {
      jest.useFakeTimers();
      const projects = projectIds(60);
      const generations: string[] = [];
      for (let i = 0; i < projects.length; i += 2) {
        jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS + 1);
        for (const id of projects.slice(i, i + 2)) {
          start(journal, id);
          generations.push(journal.readAfter(id, null, 0).generation);
        }
      }

      const kept = projects.filter(
        (id, i) => journal.readAfter(id, null, 0).generation === generations[i],
      );
      expect(kept).toEqual(projects.slice(-2));
    });

    it('keeps an empty journal that is read and removes an idle one added after it', () => {
      jest.useFakeTimers();
      const read = retained(journal, A).generation;
      const idle = retained(journal, B).generation;
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS / 3);
        journal.readAfter(A, read, 0);
      }

      journal.append('project-c', created('c1'));

      expect(retained(journal, A).generation).toBe(read);
      expect(retained(journal, B).generation).not.toBe(idle);
    });
  });

  describe('readAfter', () => {
    it('returns the next entries in order, at most maxScan and never over the scan limit', () => {
      for (let i = 1; i <= MAX_SCAN + 10; i++) journal.append(A, created(`e${i}`));
      const { generation } = retained(journal, A);

      const page = journal.readAfter(A, generation, 3, 2);
      expect(page).toMatchObject({ position: 'ok', head: MAX_SCAN + 10, floor: 0 });
      expect(page.entries.map(({ seq }) => seq)).toEqual([4, 5]);
      expect(journal.readAfter(A, generation, 0, MAX_SCAN * 2).entries).toHaveLength(MAX_SCAN);
      expect(journal.readAfter(A, generation, page.head).entries).toEqual([]);
    });

    it('reports a position that it cannot continue', () => {
      for (let i = 0; i <= MAX_PROJECT_ENTRIES; i++) journal.append(A, created(`e${i}`));
      const { generation, head, floor } = retained(journal, A);
      const at = (gen: string | null, seq: number) => {
        const { position, entries, ...state } = journal.readAfter(A, gen, seq);
        expect(state).toEqual({ generation, reason: 'restart', head, floor });
        return [position, entries.length];
      };

      expect(at(generation, floor)).toEqual(['ok', MAX_SCAN]);
      expect(at(generation, floor - 1)).toEqual(['evicted', 0]);
      expect(at(generation, head + 1)).toEqual(['future', 0]);
      expect(at('other', head)).toEqual(['other_generation', 0]);
      expect(at(null, 0)).toEqual(['other_generation', 0]);
    });
  });

  it('keeps the reason of the last replacement and invalidates earlier positions', () => {
    journal.append(A, created('a1', 'turn-1'));
    const { generation } = retained(journal, A);

    journal.replaceGeneration(A, 'owner_changed');

    expect(journal.readAfter(A, generation, 1)).toMatchObject({
      position: 'other_generation',
      reason: 'owner_changed',
      head: 0,
      entries: [],
    });
    expect(journal.append(A, created('a1', 'turn-1'))).toBe(1);
    expect(retained(journal, A).reason).toBe('owner_changed');
  });

  it('forgets a project', () => {
    journal.append(A, created('a1'));
    const { generation } = retained(journal, A);

    journal.forget(A);

    expect(journal.readAfter(A, generation, 1).position).toBe('other_generation');
    expect(retained(journal, A)).toMatchObject({ head: 0, entries: [] });
  });

  describe('listeners', () => {
    it('hear each entry, new generation and removal of their project, and nothing else', () => {
      const heard = jest.fn();
      const callsOf = (change: () => void) => {
        heard.mockClear();
        change();
        return heard.mock.calls.length;
      };
      journal.append(A, created('first', 'turn-1'));
      journal.subscribe(A, heard);

      expect(callsOf(() => journal.append(A, created('e')))).toBe(1);
      expect(callsOf(() => journal.replaceGeneration(A, 'owner_changed'))).toBe(1);
      expect(callsOf(() => journal.append(A, created('again', 'turn-1')))).toBe(1);
      expect(callsOf(() => journal.append(A, created('x'.repeat(MAX_PROJECT_BYTES))))).toBe(1);
      expect(callsOf(() => journal.forget(A))).toBe(1);

      journal.append(A, created('first', 'turn-1'));
      expect(callsOf(() => journal.append(A, moved('todo', 'todo')))).toBe(0);
      expect(callsOf(() => journal.append(A, created('again', 'turn-1')))).toBe(0);
      expect(callsOf(() => journal.append(B, created('other')))).toBe(0);
      const muted = () => journal.muteDuring(A, () => journal.append(A, created('muted')));
      expect(callsOf(muted)).toBe(0);
      // The caller of `muteDuring` states the whole write with one entry after it.
      expect(callsOf(() => journal.append(A, created('replaced')))).toBe(1);

      journal.unsubscribe(A, heard);
      expect(callsOf(() => journal.append(A, created('late')))).toBe(0);
    });

    it('are removed when they throw, and the entry and the other listeners stay', () => {
      const other = jest.fn();
      journal.subscribe(A, () => {
        throw new Error('injected');
      });
      journal.subscribe(A, other);

      expect([journal.append(A, created('a1')), journal.append(A, created('a2'))]).toEqual([1, 2]);
      expect(other).toHaveBeenCalledTimes(2);
      expect(journal.listenerCount(A)).toBe(1);
    });

    it('keep the empty journal of their project from expiry', () => {
      jest.useFakeTimers();
      const { generation } = retained(journal, A);
      const listener = jest.fn();
      journal.subscribe(A, listener);
      for (const id of [B, 'project-c']) {
        jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS + 1);
        journal.append(id, created('e'));
        expect(journal.hasGeneration(A, generation)).toBe(true);
      }

      journal.unsubscribe(A, listener);
      jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS + 1);
      journal.append('project-d', created('e'));
      expect(journal.hasGeneration(A, generation)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // Compile-time check: a new entry field must be added here on purpose. Text is not allowed.
  it('has a closed set of entry fields', () => {
    type FieldOf<T> = T extends unknown ? keyof T : never;
    const fields: Record<
      FieldOf<ProjectChangeEntry>,
      'enum' | 'id' | 'number' | 'closed record'
    > = {
      kind: 'enum',
      code: 'enum',
      reason: 'enum',
      ref: 'id',
      trackId: 'id',
      key: 'id',
      seq: 'number',
      at: 'number',
      changes: 'closed record',
      counters: 'closed record',
      related: 'closed record',
      details: 'closed record',
      phaseIds: 'id',
      otherTrackIds: 'id',
      sinceAt: 'id',
      minutes: 'number',
    };
    // @ts-expect-error A code outside the closed set cannot carry text.
    const freeCode: ProjectChangeInput['code'] = 'any text';

    expect(Object.keys(fields)).not.toContain('title');
    expect(freeCode).toBe('any text');
  });
});

// Layer: backend unit. The real journal and its real timer, under a fake clock.
describe('quiet notices', () => {
  const minute = 60_000;
  let journal: ProjectChangeJournal;
  let notices: ProjectQuietNotices;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2030-01-01T00:00:00.000Z') });
    journal = new ProjectChangeJournal();
    notices = new ProjectQuietNotices(journal);
    notices.onModuleInit();
  });

  afterEach(() => {
    notices.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const quietOf = (projectId = A) =>
    retained(journal, projectId).entries.filter((entry) => entry.kind === 'quiet');
  const minutesOf = () => quietOf().map((entry) => entry.kind === 'quiet' && entry.minutes);

  /** Passes the time with a reader that reads every ten minutes. */
  function watch(ms: number): void {
    for (let left = ms; left > 0; left -= 10 * minute) {
      journal.markRead(A);
      jest.advanceTimersByTime(Math.min(left, 10 * minute));
    }
  }

  it('states each further hour of silence once, with no other field', () => {
    journal.append(A, created('a1'));
    const sinceAt = new Date().toISOString();
    jest.advanceTimersByTime(50 * minute);
    journal.markRead(A);

    jest.advanceTimersByTime(10 * minute - 1);
    expect(quietOf()).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(quietOf()).toEqual([
      { kind: 'quiet', code: 'no_changes', sinceAt, minutes: 60, seq: 2, at: Date.now() },
    ]);

    watch(QUIET_AFTER_MS - QUIET_TICK_MS);
    expect(minutesOf()).toEqual([60]);
    watch(QUIET_TICK_MS);
    expect(minutesOf()).toEqual([60, 120]);
    watch(QUIET_AFTER_MS);
    expect(minutesOf()).toEqual([60, 120, 180]);
    // Its own notices did not move the time of the last change.
    expect(journal.lastChangeAt(A)).toBe(Date.parse(sinceAt));
  });

  it('starts the silence again after a change', () => {
    journal.append(A, created('a1'));
    watch(90 * minute);
    journal.append(A, created('a2'));

    watch(QUIET_AFTER_MS - QUIET_TICK_MS);
    expect(minutesOf()).toEqual([60]);
    watch(QUIET_TICK_MS);
    expect(minutesOf()).toEqual([60, 60]);
  });

  it('keeps the clock through a new generation', () => {
    journal.append(A, created('a1'));
    const changedAt = journal.lastChangeAt(A);
    watch(30 * minute);

    journal.replaceGeneration(A, 'continuity_lost');

    expect(journal.lastChangeAt(A)).toBe(changedAt);
    watch(30 * minute);
    expect(minutesOf()).toEqual([60]);
  });

  it('does not take a read for a change', () => {
    journal.append(A, created('a1'));
    const changedAt = journal.lastChangeAt(A);
    watch(30 * minute);

    journal.markRead(A);

    expect(journal.lastChangeAt(A)).toBe(changedAt);
    watch(30 * minute);
    expect(minutesOf()).toEqual([60]);
  });

  it('starts the clock of a project without a known change at process start', () => {
    jest.advanceTimersByTime(40 * minute);

    watch(20 * minute);

    expect(journal.lastChangeAt(A)).toBeNull();
    expect(quietOf()).toMatchObject([{ sinceAt: '2030-01-01T00:00:00.000Z', minutes: 60 }]);
  });

  it('drops the old clock when the owner changes, until a reader reads again', () => {
    journal.append(A, created('a1'));
    watch(50 * minute);

    journal.replaceGeneration(A, 'owner_changed');
    jest.advanceTimersByTime(QUIET_AFTER_MS);
    expect(journal.lastChangeAt(A)).toBeNull();
    expect(quietOf()).toHaveLength(0);

    journal.markRead(A);
    jest.advanceTimersByTime(QUIET_TICK_MS);
    expect(minutesOf()).toEqual([61]);
  });

  describe('after the empty journal of a project expired', () => {
    /** Leaves A unread until its empty journal is removed, then reads it again. */
    function expireAndRead(): void {
      const { generation } = retained(journal, A);
      jest.advanceTimersByTime(EMPTY_JOURNAL_IDLE_MS + 1);
      journal.readAfter(B, null, 0);
      expect(journal.hasGeneration(A, generation)).toBe(false);
      journal.markRead(A);
      jest.advanceTimersByTime(QUIET_TICK_MS);
    }

    it('counts no silence from before a change of the owner', () => {
      jest.advanceTimersByTime(10 * QUIET_AFTER_MS);
      journal.replaceGeneration(A, 'owner_changed');

      expireAndRead();

      expect(quietOf()).toHaveLength(0);
      watch(QUIET_AFTER_MS);
      expect(minutesOf()).toEqual([60]);
    });

    it('counts no silence from before a change that its dropped clock knew', () => {
      jest.advanceTimersByTime(10 * QUIET_AFTER_MS);
      journal.append(A, created('a1'));
      journal.replaceGeneration(A, 'continuity_lost');

      expireAndRead();

      expect(quietOf()).toHaveLength(0);
      watch(QUIET_AFTER_MS);
      expect(minutesOf()).toEqual([60]);
    });

    it('still counts from process start when the dropped clock knew nothing', () => {
      jest.advanceTimersByTime(10 * QUIET_AFTER_MS);

      expireAndRead();

      expect(quietOf()).toMatchObject([{ sinceAt: '2030-01-01T00:00:00.000Z' }]);
    });
  });

  it('gives no notice without a recent reader, for another instance or after removal', () => {
    journal.bindOwnership((projectId) => projectId !== B);
    const ids = [A, B, 'unread', 'removed'];
    for (const id of ids) journal.append(id, created('e'));
    for (const id of [A, B, 'removed']) journal.markRead(id);
    journal.forget('removed');

    jest.advanceTimersByTime(QUIET_READER_WINDOW_MS + 2 * QUIET_AFTER_MS);

    // Project A got the two notices that fall inside the window of its one read.
    expect(ids.map((id) => quietOf(id).length)).toEqual([2, 0, 0, 0]);
  });

  it('visits no journal without a recent reader', () => {
    const ids = projectIds(1_000);
    for (const id of ids) journal.readAfter(id, null, 0);
    const owns = jest.fn(() => true);
    journal.bindOwnership(owns);

    jest.advanceTimersByTime(QUIET_AFTER_MS);

    expect(owns).not.toHaveBeenCalled();
    expect(ids.every((id) => journal.readAfter(id, null, 0).head === 0)).toBe(true);
  });

  it('has one timer that does not keep the process alive and ends at shutdown', () => {
    jest.useRealTimers();
    const interval = jest.spyOn(global, 'setInterval');
    const clear = jest.spyOn(global, 'clearInterval');
    const real = new ProjectQuietNotices(journal);

    real.onModuleInit();
    const timer = interval.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    real.onModuleDestroy();

    expect(interval).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(timer);
  });
});

// Opt-in: DEVCHAIN_JOURNAL_BENCH=<report path>. The time depends on the machine, so it is
// reported and not asserted.
const report = process.env.DEVCHAIN_JOURNAL_BENCH;
(report ? describe : describe.skip)('ProjectChangeJournal timing', () => {
  it('records the time of 10,000 appends', () => {
    const inputs = Array.from({ length: 10_000 }, (_, i) => moved(`status-${i}`, 'done'));
    const runs = Array.from({ length: 5 }, () => {
      const journal = new ProjectChangeJournal();
      const start = performance.now();
      for (const input of inputs) journal.append(A, input);
      return performance.now() - start;
    });
    writeFileSync(report!, `10,000 appends, ms per run: ${runs.map((ms) => ms.toFixed(1))}\n`);
    expect(runs).toHaveLength(5);
  });
});
