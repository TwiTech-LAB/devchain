import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { ValidationError } from '../../common/errors/error-types';
import { formatToolResultText } from '../mcp/services/utils/tool-result-text';
import {
  FOLD_MS,
  ProjectChangesWaitService,
} from '../projects/services/project-changes-wait.service';
import {
  MAX_OTHER_TRACKS,
  toProjectChange,
  type ProjectChangeEntry,
  type ProjectChangeInput,
} from './project-change-entry';
import {
  isActionEdge,
  matchesTrack,
  MAX_STEP_BYTES,
  type ProjectChangeEntityGroup,
  type ProjectChangeGroup,
} from './project-change-groups';
import {
  MAX_PROJECT_ENTRIES,
  ProjectChangeJournal,
  QUIET_AFTER_MS,
} from './project-change-journal';
import type { ProjectChangeLookup } from './project-change-lookup';
import {
  MAX_GROUPS,
  MAX_RANGE_IDS,
  MAX_RESPONSE_BYTES,
  ProjectChangesReadService,
  type ProjectChangesPage,
  type ProjectChangesQuery,
  type ProjectChangesReset,
  type ProjectChangesResult,
} from './project-changes-read.service';

const mockWarn = jest.fn();
jest.mock('../../common/logging/logger', () => ({
  createLogger: () => ({ warn: (...args: unknown[]) => mockWarn(...args) }),
}));

const P = randomUUID();
const TRACK = randomUUID();
const status = {
  backlog: randomUUID(),
  progress: randomUUID(),
  review: randomUUID(),
  done: randomUUID(),
  parked: randomUUID(),
  archive: randomUUID(),
};
const LABELS = new Map([
  [status.backlog, 'Backlog'],
  [status.progress, 'In Progress'],
  [status.review, 'Review'],
  [status.done, 'Done'],
  [status.parked, 'Parked'],
  [status.archive, 'Archive'],
]);
const agents: string[] = [randomUUID(), randomUUID()];
const SESSION = randomUUID();

type ForeignIds = ProjectChangeLookup['foreignIds'];
type Status = keyof typeof status;
type FactName = ProjectChangeInput extends infer F
  ? F extends { kind: infer K extends string; code: infer C extends string }
    ? `${K}.${C}`
    : never
  : never;

/** Typed by the closed sets, so a new code does not compile without a row. */
const ACTION_EDGES: Record<FactName, boolean> = {
  'epic.created': false,
  'epic.updated': false,
  'epic.edited': false,
  'epic.deleted': false,
  'epic.comment_added': false,
  'track.created': false,
  'track.updated': false,
  'track.removed': true,
  'track.board_and_roster_invalidated': true,
  'session.starting': false,
  'session.started': false,
  'session.restored': false,
  'session.ended': true,
  'report.captured': true,
  'question.opened': true,
  'question.delegated': true,
  'question.revoked': true,
  'question.unkept': true,
  'question.escalated': true,
  'question.answered': true,
  'question.resolved': true,
  'question.withdrawn': true,
  'question.gone': true,
  'question.delivery': true,
  'agent.created': true,
  'agent.deleted': true,
  'agent.disabled_changed': true,
  'owner.changed': true,
  'team.created': true,
  'team.deleted': true,
  'team.member_added': false,
  'team.member_removed': false,
  'activity.busy': false,
  'activity.idle': false,
  'native_prompt.pending': true,
  'native_prompt.cleared': true,
  'vault_request.pending': true,
  'vault_request.resolved': true,
  'message.failed': true,
  'message.unconfirmed': true,
  'message.held': true,
  'review.created': true,
  'review.status_changed': true,
  'review.deleted': true,
  'review.comment_added': false,
  'review.comment_resolved': false,
  'review.comment_reopened': false,
  'review.comments_removed': false,
  'relation.relation_changed': false,
  'ownership.binding_changed': true,
  'ownership.frozen': true,
  'ownership.thawed': true,
  'automation.scheduled_run_failed': true,
  'automation.watcher_matched': true,
  'review_request.requested': true,
  'review_request.decided': true,
  'provider_limit.near_limit': true,
  'provider_limit.exhausted': true,
  'provider_limit.cleared': true,
};
type Bulk = Extract<ProjectChangeGroup, { kind: 'epic_bulk' }>;

const move = (from: Status, to: Status, extra: Partial<ProjectChangeInput> = {}) =>
  ({
    kind: 'epic',
    code: 'updated',
    trackId: null,
    ref: randomUUID(),
    ...extra,
    changes: { status: { before: status[from], after: status[to] }, ...extra.changes },
  }) as ProjectChangeInput;

const question = (
  code: 'opened' | 'resolved' = 'opened',
  trackId: string | null = null,
): ProjectChangeInput => ({
  kind: 'question',
  code,
  trackId,
  ref: randomUUID(),
  counters: { revision: 1 },
  related: { agentId: agents[0], sessionId: randomUUID(), runId: randomUUID() },
});

const report = (): ProjectChangeInput => ({
  kind: 'report',
  code: 'captured',
  trackId: null,
  ref: randomUUID(),
  related: { agentId: agents[0], sessionId: randomUUID(), turnId: randomUUID() },
});

const times = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));

const compactBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const isBulk = (group: ProjectChangeGroup): group is Bulk => group.kind === 'epic_bulk';
const bulkOf = (groups: ProjectChangeGroup[]) => groups.filter(isBulk);
const stepsOf = (groups: ProjectChangeGroup[]) =>
  groups.flatMap((group) => ('steps' in group ? group.steps : []));
const activitiesOf = (groups: ProjectChangeGroup[]) =>
  groups.filter((group) => group.kind === 'activity');

const activity = (
  code: 'busy' | 'idle',
  extra: Partial<Pick<ProjectChangeInput, 'trackId' | 'ref' | 'details'>> = {},
): ProjectChangeInput => ({
  kind: 'activity',
  code,
  trackId: null,
  ref: agents[0],
  related: { sessionId: SESSION },
  ...extra,
});

// Layer: backend unit. The read model is pure over the real in-memory journal. The lookup is
// its only port, so it is the only fake.
describe('ProjectChangesReadService', () => {
  let journal: ProjectChangeJournal;
  let service: ProjectChangesReadService;
  let labels: Map<string, string>;
  let liveTracks: Set<string>;
  let titleOf: (epicId: string) => string | undefined;
  let foreignIds: jest.MockedFunction<ForeignIds>;

  beforeEach(() => {
    journal = new ProjectChangeJournal();
    labels = new Map(LABELS);
    liveTracks = new Set([TRACK]);
    titleOf = () => undefined;
    foreignIds = jest.fn<ReturnType<ForeignIds>, Parameters<ForeignIds>>(async () => new Set());
    mockWarn.mockClear();
    const lookup: ProjectChangeLookup = {
      statusLabels: async () => labels,
      epicTitles: async (_projectId, ids) =>
        new Map(
          ids.flatMap((id) => {
            const title = titleOf(id);
            return title === undefined ? [] : [[id, title] as const];
          }),
        ),
      agentNames: async (_projectId, ids) =>
        new Map(ids.filter((id) => agents.includes(id)).map((id) => [id, 'Coder'])),
      hasTrack: async (_projectId, trackId) => liveTracks.has(trackId),
      foreignIds,
    };
    service = new ProjectChangesReadService(journal, lookup);
  });

  const append = (...inputs: ProjectChangeInput[]) =>
    inputs.forEach((input) => journal.append(P, input));

  /** Reads once and checks the limits that hold for every response. */
  async function read(query: ProjectChangesQuery = {}): Promise<ProjectChangesResult> {
    const result = await service.read(P, query);
    expect(compactBytes(result)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    if (result.outcome === 'changes') {
      expect(result.groups.length).toBeLessThanOrEqual(Math.min(query.limit ?? 30, MAX_GROUPS));
    }
    return result;
  }

  async function start(track?: string): Promise<string> {
    return ((await read({ track })) as ProjectChangesReset).cursor;
  }

  /** Reads page after page up to the head. A reset fails, because no caller expects one. */
  async function drain(
    after: string,
    query: Omit<ProjectChangesQuery, 'after'> = {},
  ): Promise<{ pages: ProjectChangesPage[]; groups: ProjectChangeGroup[]; cursor: string }> {
    const pages: ProjectChangesPage[] = [];
    const seen = new Set([after]);
    let cursor = after;
    for (;;) {
      const result = await read({ ...query, after: cursor });
      if (result.outcome === 'unchanged') break;
      if (result.outcome !== 'changes') throw new Error(`Unexpected ${JSON.stringify(result)}`);
      expect(seen.has(result.cursor)).toBe(false);
      seen.add(result.cursor);
      cursor = result.cursor;
      pages.push(result);
      if (!result.hasMore) {
        expect(await read({ ...query, after: cursor })).toEqual({ outcome: 'unchanged' });
        break;
      }
    }
    return { pages, groups: pages.flatMap(({ groups }) => groups), cursor };
  }

  async function rangeIds(handle: string): Promise<string[][]> {
    const pages: string[][] = [];
    for (let range: string | undefined = handle; range; ) {
      const result = await read({ range });
      if (result.outcome !== 'range' || 'unavailable' in result) throw new Error('unavailable');
      expect(result.ids.length).toBeGreaterThan(0);
      expect(result.ids.length).toBeLessThanOrEqual(MAX_RANGE_IDS);
      pages.push(result.ids);
      range = result.next;
    }
    return pages;
  }

  describe('cursor', () => {
    it('gives a head cursor, the coverage and the recovery reads without a cursor', async () => {
      append(move('backlog', 'progress'));

      const first = await read();
      expect(first).toMatchObject({
        outcome: 'reset',
        reason: 'bootstrap',
        coverage: {
          version: 7,
          domains: [
            'epics',
            'tracks',
            'sessions',
            'owner_reports',
            'agent_questions',
            'roster_and_authority',
            'agent_activity',
            'native_prompts',
            'vault_requests',
            'message_failures',
            'reviews',
            'relations',
            'ownership_and_availability',
            'review_requests',
            'provider_limits',
          ],
          notCovered: [
            'permission_prompts_of_other_providers',
            'codex_menus_and_missing_log_questions',
            'copilot_plan_limit_trust_login_and_missing_log_prompts',
            'agy_plan_limit_trust_login_and_missing_log_prompts',
            'opencode_permissions_plan_limit_trust_login_and_missing_log_prompts',
            'opencode_v1_prompts',
            'claude_prompts_not_seen',
            'provider_stalls_without_watcher_match',
            'worktrees_and_git_coordinator',
            'project_rename',
            'status_definitions',
            'home_only_sync_state',
            'questions_and_reports_before_restart',
            'review_findings',
            'review_request_derived_states',
            'native_prompts_of_unknown_sessions',
          ],
        },
        recipe: expect.stringContaining('after=cursor'),
      });
      const { cursor, recover } = first as ProjectChangesReset;
      expect(cursor.length).toBeLessThanOrEqual(256);
      expect(recover).toEqual([
        { operation: 'projects.get-progress', params: { id: P } },
        { operation: 'questions.list', params: { projectId: P } },
        { operation: 'epics.list', query: { projectId: P, type: 'all', track: 'all' } },
        { operation: 'analytics.list-open-reviews', query: { projectId: P, track: 'all' } },
        { operation: 'tracks.list', query: { projectId: P } },
        { operation: 'sessions.list', query: { projectId: P } },
      ]);

      const unchanged = await read({ after: cursor });
      expect(unchanged).toEqual({ outcome: 'unchanged' });
      expect(Buffer.byteLength(formatToolResultText(unchanged))).toBeLessThanOrEqual(40);

      append(move('progress', 'review'));
      expect(await read({ after: cursor })).toMatchObject({ outcome: 'changes', hasMore: false });
    });

    it('gives a freeze once to the readers of every track', async () => {
      const readers = await Promise.all(
        [TRACK, 'main', 'all'].map(async (track) => ({ track, after: await start(track) })),
      );

      append({ kind: 'ownership', code: 'frozen', trackId: null, ref: P });

      for (const reader of readers) {
        expect((await drain(reader.after, { track: reader.track })).groups).toMatchObject([
          { kind: 'ownership', steps: [{ code: 'frozen' }] },
        ]);
      }
    });

    it('keeps the invalidation of a track removal from the readers of other tracks', () => {
      const removal = { kind: 'track', code: 'board_and_roster_invalidated', trackId: null };
      const seen = (filter: string) => matchesTrack(removal as ProjectChangeEntry, filter);

      expect(['main', 'all', TRACK].map(seen)).toEqual([true, true, false]);
    });

    it('recovers the epics of a removed track from Main', async () => {
      const listedTrack = async () =>
        ((await read({ track: TRACK })) as ProjectChangesReset).recover.find(
          ({ operation }) => operation === 'epics.list',
        )?.query?.track;

      expect(await listedTrack()).toBe(TRACK);
      liveTracks.clear();
      expect(await listedTrack()).toBe('main');
    });

    it('refuses a cursor that this read cannot have issued', async () => {
      const other = (await service.read(randomUUID())) as ProjectChangesReset;
      append(move('backlog', 'done'));
      const ahead = await start();
      journal.replaceGeneration(P, 'owner_changed');
      const { generation } = journal.readAfter(P, null, 0);
      const future = ahead.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, generation);

      const main = await start('main');
      for (const [after, track] of [
        ['', undefined],
        ['nonsense', undefined],
        [`${main}x`, 'main'],
        ['c'.repeat(300), undefined],
        [other.cursor, undefined],
        [future, undefined],
        [main, undefined],
        [main, TRACK],
      ] as const) {
        await expect(service.read(P, { after, track })).rejects.toBeInstanceOf(ValidationError);
      }
    });

    it.each(['owner_changed', 'continuity_lost'] as const)(
      'resets a cursor of an earlier generation with reason %s',
      async (reason) => {
        append(move('backlog', 'done'));
        const after = await start();
        journal.replaceGeneration(P, reason);

        const reset = (await read({ after })) as ProjectChangesReset;
        expect(reset).toMatchObject({ outcome: 'reset', reason });
        expect(reset.recover.length).toBeGreaterThan(0);
        expect(await read({ after: reset.cursor })).toEqual({ outcome: 'unchanged' });
      },
    );

    it('resets a cursor from before a restart and one under the evicted floor', async () => {
      const after = await start();
      const restarted = new ProjectChangesReadService(new ProjectChangeJournal(), {
        statusLabels: async () => labels,
        epicTitles: async () => new Map(),
        agentNames: async () => new Map(),
        hasTrack: async () => false,
        foreignIds,
      });
      expect(await restarted.read(P, { after })).toMatchObject({
        outcome: 'reset',
        reason: 'restart',
      });

      append(...times(MAX_PROJECT_ENTRIES + 1, () => move('backlog', 'done')));
      expect(await read({ after })).toMatchObject({ outcome: 'reset', reason: 'evicted' });
    });

    it('serves two readers of one journal independently', async () => {
      const slow = await start();
      append(move('backlog', 'progress'), question());
      const fast = await start();
      append(report());

      const slowGroups = (await drain(slow)).groups;
      const fastGroups = (await drain(fast)).groups;
      expect(slowGroups.map(({ kind }) => kind)).toEqual(['epic', 'question', 'report']);
      expect(fastGroups.map(({ kind }) => kind)).toEqual(['report']);
      expect((await drain(slow)).groups).toEqual(slowGroups);
    });
  });

  describe('groups', () => {
    it('shows one mutation as one step and folds the counters of an epic', async () => {
      const after = await start();
      const ref = randomUUID();
      const edit = { kind: 'epic', code: 'edited', trackId: null, ref } as const;
      append(
        move('progress', 'review', {
          ref,
          changes: { assignee: { before: agents[0], after: null } },
        }),
        { ...edit, counters: { edits: 1 } },
        { ...edit, code: 'comment_added', counters: { comments: 1 } },
        { ...edit, counters: { edits: 1 } },
        move('review', 'done', { ref }),
      );
      titleOf = () => `${'x'.repeat(79)}é`;

      expect(await read({ after })).toMatchObject({
        groups: [
          {
            kind: 'epic',
            ref,
            track: 'main',
            title: 'x'.repeat(79),
            steps: [
              {
                seq: 1,
                code: 'updated',
                status: { from: status.progress, to: status.review },
                assignee: { from: agents[0], to: null },
              },
              { seq: 5, code: 'updated', status: { from: status.review, to: status.done } },
            ],
            edits: 2,
            comments: 1,
          },
        ],
        labels: {
          [status.progress]: 'In Progress',
          [status.review]: 'Review',
          [status.done]: 'Done',
          [agents[0]]: 'Coder',
        },
      });
    });

    it.each(Object.entries(ACTION_EDGES))('marks %s as an action edge: %s', (fact, expected) => {
      const [kind, code] = fact.split('.');
      expect(isActionEdge({ kind, code } as ProjectChangeEntry)).toBe(expected);
    });

    it('marks a relation change that blocks as an action edge', () => {
      const entry = { kind: 'relation', code: 'relation_changed', details: { blocks: true } };
      expect(isActionEdge(entry as ProjectChangeEntry)).toBe(true);
    });

    it('keeps the known details and bounds the phase IDs', () => {
      const phases = times(7, () => randomUUID());
      const change = toProjectChange({
        kind: 'review_request',
        code: 'requested',
        trackId: null,
        ref: randomUUID(),
        details: { failure: 'code', title: 'text' } as object,
        phaseIds: phases,
        otherTrackIds: [null, TRACK],
      });

      expect(change).toMatchObject({
        details: { failure: 'code' },
        phaseIds: phases.slice(0, 5),
        otherTrackIds: [null, TRACK],
      });
      expect(change?.details).not.toHaveProperty('title');
    });

    it('keeps every step of the largest review request small and its request in one group', async () => {
      const review = (
        fact: { code: 'requested' } | { code: 'decided'; reason: 'approved' | 'changes_requested' },
      ): ProjectChangeInput => ({
        kind: 'review_request',
        trackId: null,
        ref: P,
        related: { requestRef: 'rv-0123abcd', agentId: agents[0] },
        counters: { recipients: 100, phases: 20 },
        phaseIds: times(20, () => randomUUID()),
        ...fact,
      });
      const after = await start();
      append(
        review({ code: 'requested' }),
        question(),
        review({ code: 'decided', reason: 'changes_requested' }),
      );
      const { groups } = await drain(after);
      expect(groups).toMatchObject([
        {
          kind: 'review_request',
          steps: [
            { seq: 1, code: 'requested' },
            { seq: 3, code: 'decided', reason: 'changes_requested' },
          ],
        },
        { kind: 'question' },
      ]);
      for (const step of stepsOf(groups))
        expect(compactBytes({ ...step, seq: 9_999_999 })).toBeLessThanOrEqual(MAX_STEP_BYTES);
    });

    it('folds the comments of a review to its own counters', async () => {
      const after = await start();
      const ref = randomUUID();
      const review = (fact: object) =>
        ({ kind: 'review', trackId: null, ref, ...fact }) as ProjectChangeInput;
      append(
        ...times(3, () => review({ code: 'comment_added', related: { commentId: randomUUID() } })),
        review({ code: 'comment_resolved', related: { commentId: randomUUID() } }),
        review({
          code: 'status_changed',
          changes: { status: { before: 'draft', after: 'closed' } },
        }),
        review({ code: 'comment_reopened', related: { commentId: randomUUID() } }),
        review({ code: 'comments_removed', counters: { removed: 2 } }),
      );

      const group = { kind: 'review', ref, track: 'main' };
      expect((await drain(after)).groups).toEqual([
        {
          ...group,
          steps: [],
          commentsAdded: 3,
          commentsResolved: 1,
          commentsReopened: 1,
          commentsRemoved: 2,
        },
        {
          ...group,
          steps: [{ seq: 5, code: 'status_changed', status: { from: 'draft', to: 'closed' } }],
        },
      ]);
    });

    it('counts plain relations on their epic and shows each blocking one', async () => {
      const after = await start();
      const ref = randomUUID();
      const peer = randomUUID();
      const relation = (reason: 'set' | 'removed', details: object) =>
        ({
          kind: 'relation',
          code: 'relation_changed',
          reason,
          trackId: null,
          ref,
          related: { peer },
          details,
        }) as ProjectChangeInput;
      const blocked = { relation: 'blocked_by', blocks: true };
      append(
        relation('set', { relation: 'related' }),
        relation('set', blocked),
        move('backlog', 'progress', { ref }),
        relation('removed', { relation: 'related' }),
        relation('removed', blocked),
      );

      const edge = { kind: 'relation', ref, track: 'main' };
      const step = { code: 'relation_changed', peer, ...blocked };
      expect((await drain(after)).groups).toEqual([
        {
          kind: 'epic',
          ref,
          track: 'main',
          relations: 2,
          steps: [
            { seq: 3, code: 'updated', status: { from: status.backlog, to: status.progress } },
          ],
        },
        { ...edge, steps: [{ seq: 2, reason: 'set', ...step }] },
        { ...edge, steps: [{ seq: 5, reason: 'removed', ...step }] },
      ]);
    });

    it('folds the activity of each agent in a page to its latest state', async () => {
      const after = await start();
      const now = jest.spyOn(Date, 'now');
      const at = (minute: number, ...inputs: ProjectChangeInput[]) => {
        now.mockReturnValue(Date.UTC(2026, 0, 1, 0, minute));
        append(...inputs);
      };
      try {
        at(1, activity('idle', { details: { fallback: true } }));
        const asked = question();
        at(2, activity('busy'), asked, activity('busy', { ref: agents[1], trackId: TRACK }));
        at(3, activity('idle'), activity('busy'), activity('idle'));
        at(4, activity('busy'));
        const { pages, groups, cursor } = await drain(after);
        expect(groups).toMatchObject([
          {
            kind: 'activity',
            ref: agents[0],
            track: 'main',
            seq: 8,
            state: 'busy',
            since: '2026-01-01T00:04:00.000Z',
            sessionId: SESSION,
            transitions: 6,
          },
          { kind: 'question', ref: asked.ref, steps: [{ seq: 3 }] },
          { kind: 'activity', ref: agents[1], track: TRACK, state: 'busy', transitions: 1 },
        ]);
        // Another edge followed the idle that the fallback had forced.
        expect(groups[0]).not.toHaveProperty('fallback');
        expect(pages[0].labels).toEqual({ [agents[0]]: 'Coder', [agents[1]]: 'Coder' });

        at(20, activity('idle', { details: { fallback: true } }));
        expect((await drain(cursor)).groups).toMatchObject([
          { state: 'idle', fallback: true, transitions: 1 },
        ]);
      } finally {
        now.mockRestore();
      }
    });

    it('gives every action edge its own group', async () => {
      const after = await start();
      const ref = randomUUID();
      const edges: ProjectChangeInput[] = [
        { ...question(), ref },
        { ...question('resolved'), ref },
        { kind: 'question', code: 'delivery', reason: 'failed', trackId: null, ref },
        { kind: 'session', code: 'ended', reason: 'crashed', trackId: null, ref },
        { kind: 'session', code: 'ended', reason: 'launch_failed', trackId: null, ref },
        report(),
        { kind: 'track', code: 'removed', trackId: TRACK, ref: TRACK },
        {
          kind: 'track',
          code: 'board_and_roster_invalidated',
          trackId: null,
          ref: TRACK,
          counters: { epics: 2, agents: 1, reviews: 0 },
        },
      ];
      append(...edges);

      const { groups } = await drain(after);
      expect(groups).toHaveLength(edges.length);
      expect(stepsOf(groups).map(({ code, reason }) => [code, reason])).toEqual([
        ['opened', undefined],
        ['resolved', undefined],
        ['delivery', 'failed'],
        ['ended', 'crashed'],
        ['ended', 'launch_failed'],
        ['captured', undefined],
        ['removed', undefined],
        ['board_and_roster_invalidated', undefined],
      ]);
      expect(stepsOf(groups)[7]).toMatchObject({ epics: 2, agents: 1, reviews: 0 });
    });

    it.each([
      [4, ['epic', 'epic', 'epic', 'epic']],
      [5, ['epic_bulk']],
    ])('shows %i archive moves as %j', async (count, kinds) => {
      const after = await start();
      append(...times(count, () => move('done', 'archive')));

      const { groups } = await drain(after);
      expect(groups.map(({ kind }) => kind)).toEqual(kinds);
      expect(bulkOf(groups).flatMap(({ moves }) => moves)).toEqual(
        count === 5 ? [{ from: status.done, to: status.archive, count }] : [],
      );
    });

    it('ends a block and a run of repeats at every action edge', async () => {
      const after = await start();
      const session = { kind: 'session', trackId: null, ref: randomUUID() } as const;
      const edges: ProjectChangeInput[] = [
        question(),
        report(),
        { ...session, code: 'ended', reason: 'crashed' },
        { kind: 'track', code: 'removed', trackId: TRACK, ref: TRACK },
      ];
      const starting: ProjectChangeInput = { ...session, code: 'starting' };
      const moves = () => times(5, () => move('done', 'archive'));
      append(...edges.flatMap((edge) => [...moves(), starting, edge]));

      const { groups } = await drain(after);
      expect(bulkOf(groups).map((block) => block.moves[0].count)).toEqual([5, 5, 5, 5]);
      expect(stepsOf(groups).filter(({ code }) => code === 'starting')).toHaveLength(4);
    });

    it('keeps other status moves, compound changes and other tracks out of a block', async () => {
      const after = await start();
      const parked = move('done', 'parked');
      const compound = move('done', 'archive', {
        changes: { assignee: { before: agents[0], after: null } },
      });
      const edited = move('done', 'archive', { counters: { edits: 1 } });
      const main = times(6, () => move('done', 'archive'));
      const track = times(5, () => move('done', 'archive', { trackId: TRACK }));
      append(...main.slice(0, 3), parked, ...track.slice(0, 2), compound);
      append(...main.slice(3), edited, ...track.slice(2));

      const { groups } = await drain(after);
      expect(
        groups.flatMap((group) => (isBulk(group) ? [] : [(group as ProjectChangeEntityGroup).ref])),
      ).toEqual([parked.ref, compound.ref, edited.ref]);
      const blocks = bulkOf(groups);
      expect(blocks.map((block) => [block.track, block.moves[0].count])).toEqual([
        ['main', 6],
        [TRACK, 5],
      ]);
      expect((await rangeIds(blocks[0].handle)).flat()).toEqual(main.map(({ ref }) => ref));
      expect((await rangeIds(blocks[1].handle)).flat()).toEqual(track.map(({ ref }) => ref));
    });
  });

  describe('track filter', () => {
    it('shows a move between Main and a track to both readers and nothing else of the other', async () => {
      const [all, main, track] = [await start(), await start('main'), await start(TRACK)];
      const moved = move('done', 'done', {
        trackId: TRACK,
        changes: { track: { before: null, after: TRACK } },
      });
      const inMain = move('backlog', 'progress');
      const inTrack = move('backlog', 'progress', { trackId: TRACK });
      const removed: ProjectChangeInput = {
        kind: 'track',
        code: 'removed',
        trackId: TRACK,
        ref: TRACK,
      };
      append(inMain, moved, inTrack, removed);

      const refs = async (after: string, filter?: string) =>
        (await drain(after, { track: filter })).groups.map(
          (group) => (group as ProjectChangeEntityGroup).ref,
        );
      expect(await refs(main, 'main')).toEqual([inMain.ref, moved.ref, TRACK]);
      expect(await refs(track, TRACK)).toEqual([moved.ref, inTrack.ref, TRACK]);
      expect(await refs(all)).toEqual([inMain.ref, moved.ref, inTrack.ref, TRACK]);
      const [step] = stepsOf((await drain(track, { track: TRACK })).groups);
      expect(step.track).toEqual({ from: 'main', to: TRACK });
    });

    it('gives an entry to each further track once, and to every track above the limit', async () => {
      const review = (otherTrackIds: Array<string | null>): ProjectChangeInput => ({
        kind: 'review_request',
        code: 'requested',
        ref: randomUUID(),
        trackId: randomUUID(),
        otherTrackIds,
      });
      const tracks = times(MAX_OTHER_TRACKS + 1, () => randomUUID());
      const listed = review([null, ...tracks.slice(2)]);
      const everywhere = review(tracks);
      const refsFor = async (filter: string) => {
        const after = await start(filter);
        append(listed, everywhere);
        return (await drain(after, { track: filter })).groups.map(
          (group) => (group as ProjectChangeEntityGroup).ref,
        );
      };
      for (const filter of ['main', tracks[MAX_OTHER_TRACKS], 'all'])
        expect(await refsFor(filter)).toEqual([listed.ref, everywhere.ref]);
      for (const filter of [tracks[0], TRACK])
        expect(await refsFor(filter)).toEqual([everywhere.ref]);
    });

    it('advances over 1,500 track entries to the next Main change (W5)', async () => {
      const after = await start('main');
      append(...times(1_500, () => move('backlog', 'progress', { trackId: TRACK })));
      const next = move('progress', 'review');
      append(next);

      const { pages } = await drain(after, { track: 'main' });
      expect(pages.map(({ groups, hasMore }) => [groups.length, hasMore])).toEqual([
        [0, true],
        [0, true],
        [1, false],
      ]);
      expect(pages[2].groups).toMatchObject([{ ref: next.ref }]);
    });
  });

  describe('limits', () => {
    it('returns an epic with 100 steps over several pages, every step once and in order', async () => {
      const after = await start();
      const ref = randomUUID();
      const swap = (i: number) => (i % 2 ? move('review', 'progress') : move('progress', 'review'));
      append(...times(100, (i) => ({ ...swap(i), ref })));

      const { pages, groups } = await drain(after);
      expect(pages.length).toBeGreaterThan(1);
      expect(stepsOf(groups).map(({ seq }) => seq)).toEqual(times(100, (i) => i + 1));
    });

    it('drops the labels of a page that is too large and keeps its facts', async () => {
      const after = await start();
      append(
        ...times(
          MAX_GROUPS,
          (): ProjectChangeInput => ({
            kind: 'epic',
            code: 'deleted',
            trackId: null,
            ref: randomUUID(),
          }),
        ),
      );
      const bare = (await read({ after })) as ProjectChangesPage;
      titleOf = () => 'short';
      const titled = (await read({ after })) as ProjectChangesPage;
      titleOf = () => '"'.repeat(80);

      expect(titled.groups[0]).toHaveProperty('title', 'short');
      expect(titled.cursor).toBe(bare.cursor);
      expect(await read({ after })).toEqual(bare);
    });

    it.each([
      ['a step', { related: { sessionId: 'x'.repeat(600) } }],
      ['a group', { ref: 'x'.repeat(MAX_RESPONSE_BYTES) }],
    ])('resets past %s that cannot be shown', async (_name, wide) => {
      const after = await start();
      append(question(), { ...question(), ...wide } as ProjectChangeInput, question());

      const page = (await read({ after })) as ProjectChangesPage;
      expect(page).toMatchObject({ groups: [{ steps: [{ seq: 1 }] }], hasMore: true });
      const reset = (await read({ after: page.cursor })) as ProjectChangesReset;
      expect(reset).toMatchObject({ outcome: 'reset', reason: 'continuity_lost' });
      expect(reset.recover.length).toBeGreaterThan(0);
      expect(await read({ after: reset.cursor })).toEqual({ outcome: 'unchanged' });
    });

    it('shows a report with a very long turn ID without that ID', async () => {
      const after = await start();
      const input = report();
      append({ ...input, related: { ...input.related, turnId: 'x'.repeat(512) } });

      const [step] = stepsOf((await drain(after)).groups);
      expect(step).toMatchObject({ code: 'captured', sessionId: input.related!.sessionId });
      expect(step).not.toHaveProperty('turnId');
    });
  });

  describe('range', () => {
    it('reads the IDs only while the whole block is retained in the same generation', async () => {
      const after = await start();
      append(...times(5, () => move('done', 'archive')));
      const [{ handle }] = bulkOf((await drain(after)).groups);
      const unavailable = {
        outcome: 'range',
        unavailable: true,
        recover: [{ operation: 'epics.list', query: { projectId: P, type: 'all', track: 'all' } }],
      };

      append(...times(MAX_PROJECT_ENTRIES - 5, () => move('backlog', 'done')));
      expect(await rangeIds(handle)).toHaveLength(1);
      append(move('backlog', 'done'));
      expect(await read({ range: handle })).toEqual(unavailable);
      journal.replaceGeneration(P, 'owner_changed');
      expect(await read({ range: handle })).toEqual(unavailable);
    });

    it.each([
      ['the byte limit', () => randomUUID()],
      ['the ID limit', (i: number) => `e${i}`],
    ])('pages the IDs of a large block at %s', async (_name, refOf) => {
      const after = await start();
      const moves = times(450, (i) => move('done', 'archive', { ref: refOf(i) }));
      // An epic that was archived twice is one ID.
      append(...moves, move('backlog', 'archive', { ref: moves[0].ref }));
      const [{ handle }] = bulkOf((await drain(after)).groups);

      const pages = await rangeIds(handle);
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.flat()).toEqual(moves.map(({ ref }) => ref));
    });

    it('answers unavailable when the statuses no longer describe the same block', async () => {
      const after = await start();
      append(...times(5, () => move('done', 'archive')));
      const [{ handle }] = bulkOf((await drain(after)).groups);

      labels.set(status.archive, 'Kept');

      expect(await read({ range: handle })).toMatchObject({ unavailable: true });
    });

    it('refuses a handle that no page can have issued', async () => {
      const after = await start();
      append(...times(5, () => move('done', 'archive')));
      const { groups, cursor } = await drain(after);
      const [{ handle }] = bulkOf(groups);
      const parts = handle.split('.');
      const forge = (index: number, value: string) =>
        parts.map((part, i) => (i === index ? value : part)).join('.');

      for (const range of ['', cursor, forge(1, 'A'.repeat(16)), forge(4, '6'), forge(4, '600')]) {
        await expect(service.read(P, { range })).rejects.toBeInstanceOf(ValidationError);
      }
      expect(await read({ range: forge(6, 'A'.repeat(16)) })).toMatchObject({ unavailable: true });
    });
  });

  describe('IDs of other projects', () => {
    const created = (ref: string = randomUUID()): ProjectChangeInput => ({
      kind: 'agent',
      code: 'created',
      trackId: null,
      ref,
    });

    it('asks once for a page of 30 groups, and hides and reports what it finds', async () => {
      const after = await start();
      const [own, foreign] = [randomUUID(), randomUUID()];
      append(created(own), created(foreign), ...times(28, () => created()));
      foreignIds.mockResolvedValue(new Set([foreign]));

      const { groups } = (await read({ after })) as ProjectChangesPage;
      expect(groups).toHaveLength(30);
      expect(groups.slice(0, 2)).toMatchObject([{ ref: own }, { ref: 'other_project' }]);
      expect(foreignIds).toHaveBeenCalledTimes(1);
      expect(foreignIds.mock.calls[0][0]).toBe(P);
      expect(new Set(foreignIds.mock.calls[0][1]).size).toBe(30);
      expect(mockWarn).toHaveBeenCalledTimes(1);
      expect(mockWarn.mock.calls[0][0]).toEqual({
        code: 'FOREIGN_ID_IN_PROJECT_CHANGES',
        projectId: P,
        kinds: ['agent'],
      });
    });

    it('asks nothing for a page without UUIDs', async () => {
      const after = await start();
      append(created('operator'));
      expect(await read({ after })).toMatchObject({ groups: [{ ref: 'operator' }] });
      expect(foreignIds).not.toHaveBeenCalled();
    });

    it('leaves them out of a range, also when they fill a page, and reaches its end', async () => {
      const after = await start();
      const refs = times(450, () => randomUUID());
      append(...refs.map((ref) => move('done', 'archive', { ref })));
      const [{ handle }] = bulkOf((await drain(after)).groups);
      const foreign = new Set(refs.filter((_, index) => index < 200 || index % 2 === 0));
      foreignIds.mockResolvedValue(foreign);
      mockWarn.mockClear();

      const pages: string[][] = [];
      for (let range: string | undefined = handle; range; ) {
        const result = await read({ range });
        if (result.outcome !== 'range' || 'unavailable' in result) throw new Error('unavailable');
        pages.push(result.ids);
        range = result.next;
      }
      expect(pages[0]).toEqual([]);
      expect(pages.flat()).toEqual(refs.filter((ref) => !foreign.has(ref)));
      expect(mockWarn.mock.calls[0][0]).toMatchObject({ projectId: P, kinds: ['epic_bulk'] });
    });

    it('fails a page and a range that it cannot check', async () => {
      const after = await start();
      append(...times(5, () => move('done', 'archive')));
      const [{ handle }] = bulkOf((await drain(after)).groups);
      const failure = new Error('database is locked');
      foreignIds.mockRejectedValue(failure);

      await expect(service.read(P, { after })).rejects.toBe(failure);
      await expect(service.read(P, { range: handle })).rejects.toBe(failure);
    });
  });

  describe('workloads', () => {
    /** The 7 edges. The busy observations between them never reach the journal. */
    function busyDay() {
      const asked = question();
      return [
        activity('idle'), // blocked: it waits for the answer
        asked,
        { ...question('resolved'), ref: asked.ref },
        activity('busy'), // resumed
        move('progress', 'review'),
        activity('idle'),
        report(),
      ];
    }

    it.each(times(7, (index) => index + 1))(
      'W1: shows every edge once when a reader reads after each %i edges',
      async (chunk) => {
        const inputs = busyDay();
        let after = await start();
        const groups: ProjectChangeGroup[] = [];
        for (let i = 0; i < inputs.length; i += chunk) {
          append(...inputs.slice(i, i + chunk));
          const next = await drain(after);
          after = next.cursor;
          groups.push(...next.groups);
        }
        expect(groups.length).toBeLessThanOrEqual(8);
        expect(stepsOf(groups).map(({ code }) => code)).toEqual([
          'opened',
          'resolved',
          'updated',
          'captured',
        ]);
        const activities = activitiesOf(groups);
        expect(activities.reduce((sum, { transitions }) => sum + transitions, 0)).toBe(3);
        expect(activities[activities.length - 1]).toMatchObject({ state: 'idle', seq: 6 });
      },
    );

    it('W1: prints the size of the page with all edges', async () => {
      const after = await start();
      append(...busyDay());
      const { pages } = await drain(after);
      expect(pages).toHaveLength(1);
      expect(pages[0].groups).toHaveLength(5);
      // The repository has no o200k_base tokenizer. DEVCHAIN_O200K names a module with encode().
      const { DEVCHAIN_O200K: tokenizer } = process.env;
      const text = formatToolResultText(pages[0]);
      const tokens = tokenizer
        ? `${jest.requireActual<{ encode(text: string): number[] }>(tokenizer).encode(text).length} tokens`
        : 'tokens not measured';
      console.info(`W1 edges: ${Buffer.byteLength(text)} bytes formatted, ${tokens}`);
    });

    /** 659 updates: 270 change status and assignee, 294 only status, 40 only assignee, 55 none. */
    function boardWeek(): ProjectChangeInput[] {
      const epics = times(120, () => randomUUID());
      const swap = { before: agents[0], after: agents[1] };
      const same = { before: agents[0], after: agents[0] };
      return times(659, (i) => {
        const ref = epics[i % epics.length];
        if (i < 84) return move('progress', 'review', { ref, changes: { assignee: swap } });
        if (i < 270) return move('backlog', 'progress', { ref, changes: { assignee: swap } });
        if (i < 526) return move('review', 'done', { ref, changes: { assignee: same } });
        if (i < 564) return move('review', 'done', { ref });
        return move('done', 'done', { ref, changes: { assignee: i < 604 ? swap : same } });
      });
    }

    it('W2: shows 604 steps with 84 handoffs and no unchanged field', async () => {
      const after = await start();
      append(...boardWeek());

      const steps = stepsOf((await drain(after)).groups);
      expect(steps).toHaveLength(604);
      expect(new Set(steps.map(({ seq }) => seq)).size).toBe(604);
      const handoffs = steps.filter(
        (step) =>
          step.status?.from === status.progress &&
          step.status.to === status.review &&
          step.assignee,
      );
      expect(handoffs).toHaveLength(84);
      const unchanged = steps.filter((step) =>
        [step.status, step.assignee].some((pair) => pair && pair.from === pair.to),
      );
      expect(unchanged).toEqual([]);
    });

    const fromDone = (count: number) => times(count, () => move('done', 'archive'));
    const fromBacklog = (count: number) => times(count, () => move('backlog', 'archive'));
    const archiveBursts: Record<string, () => ProjectChangeInput[]> = {
      'one after the other': () => [...fromDone(154), ...fromBacklog(94)],
      alternating: () => {
        const [done, backlog] = [fromDone(154), fromBacklog(94)];
        return done.flatMap((entry, i) => (backlog[i] ? [entry, backlog[i]] : [entry]));
      },
      'in runs': () => {
        const [done, backlog] = [fromDone(154), fromBacklog(94)];
        return times(22, (i) => [
          ...done.slice(i * 7, i * 7 + 7),
          ...backlog.slice(i * 5, i * 5 + 5),
        ]).flat();
      },
    };

    it.each(Object.keys(archiveBursts))(
      'W4a: shows 248 archive moves %s and a question in one page',
      async (order) => {
        const after = await start();
        const moves = archiveBursts[order]();
        const asked = question();
        const parked = move('done', 'parked');
        append(...moves.slice(0, 100), asked, ...moves.slice(100));

        const { pages, groups } = await drain(after);
        expect(pages).toHaveLength(1);
        expect(groups.length).toBeLessThanOrEqual(4);
        expect(groups.filter(({ kind }) => kind === 'question')).toMatchObject([
          { ref: asked.ref },
        ]);
        const counts = new Map<string | null, number>();
        for (const { from, count } of bulkOf(groups).flatMap((block) => block.moves)) {
          counts.set(from, (counts.get(from) ?? 0) + count);
        }
        expect([counts.get(status.done), counts.get(status.backlog)]).toEqual([154, 94]);
        const ids = (await Promise.all(bulkOf(groups).map(({ handle }) => rangeIds(handle)))).flat(
          2,
        );
        expect(ids).toHaveLength(248);
        expect(new Set(ids)).toEqual(new Set(moves.map(({ ref }) => ref)));

        append(...moves.slice(0, 5), parked, ...moves.slice(5, 10));
        const second = (await drain(pages[0].cursor)).groups;
        expect(second.map(({ kind }) => kind)).toEqual(['epic_bulk', 'epic']);
        expect(second[1]).toMatchObject({ ref: parked.ref });
      },
    );

    it('W4b: counts every move once while the burst still arrives', async () => {
      let after = await start();
      const moves = archiveBursts.alternating();
      const inputs = [...moves.slice(0, 100), question(), ...moves.slice(100)];
      const groups: ProjectChangeGroup[] = [];
      for (let i = 0; i < inputs.length; i += 23) {
        append(...inputs.slice(i, i + 23));
        const next = await drain(after);
        after = next.cursor;
        groups.push(...next.groups);
      }
      const bulk = bulkOf(groups).flatMap((block) => block.moves);
      const single = stepsOf(groups).filter(({ code }) => code === 'updated');
      expect(bulk.reduce((sum, { count }) => sum + count, 0) + single.length).toBe(248);
      expect(groups.filter(({ kind }) => kind === 'question')).toHaveLength(1);
    });

    // Opt-in: DEVCHAIN_CHANGES_REPORT=<file> and DEVCHAIN_O200K=<module with encode()>. The
    // repository has no o200k_base tokenizer, so the caller names one.
    const { DEVCHAIN_CHANGES_REPORT: file, DEVCHAIN_O200K: tokenizer } = process.env;
    (file && tokenizer ? it : it.skip)('reports the size of the workload pages', async () => {
      const { encode } = jest.requireActual<{ encode(text: string): number[] }>(tokenizer!);
      titleOf = () => 'Feeders: Record epic and track changes in commit order';
      const lines: string[] = [];
      const workloads: Array<[string, ProjectChangeInput[]]> = [
        ['W1 edges page', busyDay()],
        ['W2 first page', boardWeek()],
        ['W4a page', [...fromDone(154), question(), ...fromBacklog(94)]],
      ];
      for (const [name, inputs] of workloads) {
        const after = await start();
        append(...inputs);
        const { pages } = await drain(after);
        const size = (texts: string[]) =>
          [
            Buffer.byteLength(texts.join('')),
            'bytes',
            encode(texts.join('')).length,
            'tokens',
          ].join(' ');
        const formatted = pages.map(formatToolResultText);
        const compact = pages.map((page) => JSON.stringify(page));
        lines.push(
          `${name}: first page ${size(formatted.slice(0, 1))} formatted, ` +
            `${size(compact.slice(0, 1))} compact, ${pages[0].groups.length} groups; ` +
            `all ${pages.length} pages ${size(formatted)} formatted, ${size(compact)} compact`,
        );
      }
      writeFileSync(file!, `${lines.join('\n')}\n`);
      expect(lines).toHaveLength(3);
    });
  });

  // A fixed seed for each case keeps a failure reproducible. The oracle is the journal input.
  it.each(times(40, (seed) => seed))(
    'represents every matching fact exactly once within the limits (seed %i)',
    async (seed) => {
      let state = seed + 1;
      const random = (bound: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % bound;
      };
      const pick = <T>(items: readonly T[]) => items[random(items.length)];
      const epics = times(1 + random(60), () => randomUUID());
      const names = Object.keys(status) as Status[];
      const trackIds = [null, TRACK];
      const makers: Array<() => ProjectChangeInput> = [
        () => move(pick(names), pick(names), { ref: pick(epics), trackId: pick(trackIds) }),
        () => move('done', 'archive', { ref: pick(epics), trackId: pick(trackIds) }),
        () => move('backlog', 'archive', { ref: pick(epics), trackId: pick(trackIds) }),
        () =>
          move(pick(names), 'archive', {
            ref: pick(epics),
            changes: { assignee: { before: pick(agents), after: null } },
          }),
        () => ({ kind: 'epic', code: 'edited', trackId: null, ref: pick(epics) }),
        () => ({ kind: 'epic', code: 'comment_added', trackId: null, ref: pick(epics) }),
        () => ({ kind: 'session', code: 'started', trackId: pick(trackIds), ref: pick(epics) }),
        () => question('opened', pick(trackIds)),
        () => activity(pick(['busy', 'idle']), { trackId: pick(trackIds), ref: pick(agents) }),
        report,
      ];
      titleOf = (id) => (random(4) === 0 ? undefined : '"é'.repeat(id.charCodeAt(0) % 60));
      const track = pick(['all', 'main', TRACK]);
      const limit = pick([undefined, 1, 5, 30]);
      let after = await start(track);
      const groups: ProjectChangeGroup[] = [];
      const inputs: ProjectChangeInput[] = [];
      for (let burst = 0; burst < 4; burst++) {
        const burstMakers = times(1 + random(4), () => pick(makers));
        const added = times(random(200), () => pick(burstMakers)()).filter(
          (input) => journal.append(P, input) !== null,
        );
        inputs.push(...added);
        const next = await drain(after, { track, limit });
        after = next.cursor;
        groups.push(...next.groups);
      }

      const expected = inputs
        .map((input, index) => ({ input, seq: index + 1 }))
        .filter(({ input }) => track === 'all' || (input.trackId ?? 'main') === track);
      const facts = (code: string) => expected.filter(({ input }) => input.code === code);
      const steps = stepsOf(groups);
      const entities = groups.filter(
        (group): group is ProjectChangeEntityGroup => 'steps' in group,
      );
      const sum = (values: Array<number | undefined>) =>
        values.reduce<number>((total, value) => total + (value ?? 0), 0);

      expect(sum(entities.map(({ edits }) => edits))).toBe(facts('edited').length);
      expect(sum(entities.map(({ comments }) => comments))).toBe(facts('comment_added').length);
      expect(sum(activitiesOf(groups).map(({ transitions }) => transitions))).toBe(
        facts('busy').length + facts('idle').length,
      );
      expect(new Set(steps.map(({ seq }) => seq)).size).toBe(steps.length);
      for (const code of ['started', 'opened', 'captured']) {
        const counted = steps.filter((step) => step.code === code).map(({ count }) => count ?? 1);
        expect(sum(counted)).toBe(facts(code).length);
      }

      const shown = new Set(steps.map(({ seq }) => seq));
      const folded = facts('updated').filter(({ seq }) => !shown.has(seq));
      const blocks = bulkOf(groups);
      expect(sum(blocks.flatMap(({ moves }) => moves.map(({ count }) => count)))).toBe(
        folded.length,
      );
      for (const { input } of folded) {
        expect(Object.keys(input.changes!)).toEqual(['status']);
        expect(input.changes!.status!.after).toBe(status.archive);
      }
      const ids = new Set<string>();
      for (const { handle } of blocks) {
        const block = (await rangeIds(handle)).flat();
        expect(new Set(block).size).toBe(block.length);
        block.forEach((id) => ids.add(id));
      }
      expect(ids).toEqual(new Set(folded.map(({ input }) => input.ref)));
    },
  );
});

// Layer: backend unit. The real journal, read model and wait service; only the project checks
// and the lookup are fakes.
describe('quiet notices in a read', () => {
  const lookup: ProjectChangeLookup = {
    statusLabels: async () => LABELS,
    epicTitles: async () => new Map(),
    agentNames: async () => new Map(),
    hasTrack: async () => true,
    foreignIds: async () => new Set<string>(),
  };
  let journal: ProjectChangeJournal;
  let service: ProjectChangesReadService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2030-01-01T00:00:00.000Z') });
    journal = new ProjectChangeJournal();
    service = new ProjectChangesReadService(journal, lookup);
  });

  afterEach(() => jest.useRealTimers());

  const bootstrap = async (track?: string) =>
    (await service.read(P, { track })) as ProjectChangesReset;

  /** Reads now and lets the given time pass before the next tick. */
  function silence(ms = QUIET_AFTER_MS): void {
    journal.markRead(P);
    jest.advanceTimersByTime(ms);
    journal.appendQuietNotices();
  }

  it('states the time of the last change in a reset, or null when unknown', async () => {
    expect((await bootstrap()).lastChangeAt).toBeNull();

    journal.append(P, move('backlog', 'progress'));
    jest.advanceTimersByTime(1_000);

    expect((await bootstrap()).lastChangeAt).toBe('2030-01-01T00:00:00.000Z');
  });

  it('folds the notices of a page to the latest, in its own group, for every track', async () => {
    const { cursor } = await bootstrap(TRACK);
    silence();
    silence();

    expect(await service.read(P, { after: cursor, track: TRACK })).toMatchObject({
      outcome: 'changes',
      groups: [
        {
          kind: 'quiet',
          seq: 2,
          code: 'no_changes',
          sinceAt: '2030-01-01T00:00:00.000Z',
          minutes: 120,
          count: 2,
        },
      ],
    });
  });

  it('keeps a notice out of a bulk block', async () => {
    const { cursor } = await bootstrap();
    const archive = () => times(5, () => journal.append(P, move('done', 'archive')));
    archive();
    silence();
    archive();

    const page = (await service.read(P, { after: cursor })) as ProjectChangesPage;

    expect(page.groups.map(({ kind }) => kind)).toEqual(['epic_bulk', 'quiet', 'epic_bulk']);
  });

  it('wakes a parked read, which receives the notice', async () => {
    const waits = new ProjectChangesWaitService(
      {
        read: (projectId: string, query: ProjectChangesQuery) => service.read(projectId, query),
      } as ConstructorParameters<typeof ProjectChangesWaitService>[0],
      service,
      journal,
    );
    const { cursor } = await bootstrap();
    jest.advanceTimersByTime(QUIET_AFTER_MS);

    const answer = waits.readOrWait(P, { after: cursor }, 20_000, true);
    await jest.advanceTimersByTimeAsync(0);
    expect(waits.stats.parked).toBe(1);
    journal.appendQuietNotices();
    await jest.advanceTimersByTimeAsync(FOLD_MS);

    expect(await answer).toMatchObject({ outcome: 'changes', groups: [{ kind: 'quiet' }] });
    expect(waits.stats).toMatchObject({ parked: 0, wakes: 1 });
  });
});
