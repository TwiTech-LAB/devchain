import type Database from 'better-sqlite3';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { createTrackInput } from '../../../../../test/factories/track';
import type { EventLogService } from '../../../events/services/event-log.service';
import { EventsService } from '../../../events/services/events.service';
import { EpicsService } from '../../../epics/services/epics.service';
import { ManagedProjectionLock } from '../../../external-integrations/subscribers/managed-projection-lock';
import type { SettingsService } from '../../../settings/services/settings.service';
import { LocalStorageService } from '../../../storage/local/local-storage.service';
import type { Agent, Epic, Project } from '../../../storage/models/domain.models';
import type { DeliveryOutcome, GateEvent } from '../../../storage/models/gate-event';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import {
  CreateEpicParamsSchema,
  GetEpicByIdParamsSchema,
  SendMessageParamsSchema,
  type GetEpicByIdResponse,
  type McpResponse,
  type SendMessageParams,
  type SessionContext,
} from '../../dtos/mcp.dto';
import { handleSendMessage } from './chat-tools';
import type { EpicToolContext } from './epic-context';
import { handleCreateEpic, handleGetEpicById } from './epic-tools';

type Reply = NonNullable<NonNullable<SendMessageParams['review']>['reply']>;

/**
 * Real SQLite, storage and epic service: the review set, the states and the moves come from the
 * stored epics and facts, so only the real database shows what a call leaves.
 */
describe('Review gates through the MCP epic tools', () => {
  const SESSION_ID = '11111111-2222-4333-8444-555555555555';
  let sqlite: Database.Database;
  let storage: LocalStorageService;
  let epicsService: EpicsService;
  let project: Project;
  let owner: Agent;
  let reviewer: Agent;
  let caller: SessionContext;
  let gate: ProjectWriteGate;
  let agent: (name: string, trackId?: string | null) => Promise<Agent>;

  beforeEach(async () => {
    ({ sqlite } = createTestDatabase());
    sqlite.pragma('foreign_keys = ON');
    gate = new ProjectWriteGate();
    storage = new LocalStorageService(drizzle(sqlite), undefined, undefined, gate);
    const events = new EventsService(new EventEmitter2(), {
      announceCommitted: jest.fn(),
    } as unknown as EventLogService);
    epicsService = new EpicsService(
      storage,
      events,
      { getAutoCleanStatusIds: () => [] } as unknown as SettingsService,
      new EventEmitter2(),
      gate,
      {} as never,
      { pullNow: jest.fn() } as never,
      new ManagedProjectionLock(),
      { isClaimedHost: () => false },
      { write: jest.fn() },
    );
    project = await storage.createProject({
      name: 'Gates',
      description: null,
      rootPath: '/tmp/gates',
      isTemplate: false,
    });
    const provider = await storage.createProvider({ name: 'provider-gates' });
    const profile = await storage.createAgentProfile({ projectId: project.id, name: 'Profile' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'config',
      options: null,
      env: null,
    });
    agent = (name, trackId = null) =>
      storage.createAgent({
        projectId: project.id,
        profileId: profile.id,
        providerConfigId: config.id,
        name,
        trackId,
      });
    owner = await agent('Owner');
    reviewer = await agent('Reviewer');
    caller = agentCaller(owner);
  });

  function agentCaller({ id, name, trackId = null }: Agent): SessionContext {
    return {
      type: 'agent',
      session: { id: SESSION_ID, agentId: id, status: 'running', startedAt: '2026-01-01' },
      agent: { id, name, projectId: project.id, trackId },
      project: { id: project.id, name: project.name, rootPath: project.rootPath },
    };
  }

  afterEach(() => sqlite.close());

  const ctx = (): EpicToolContext =>
    ({
      storage,
      epicsService,
      gateEvents: storage,
      resolveSessionContext: async () => ({ success: true, data: caller }),
    }) as unknown as EpicToolContext;

  async function call(
    schema: z.ZodTypeAny,
    handler: (context: EpicToolContext, params: unknown) => Promise<McpResponse>,
    params: Record<string, unknown>,
  ): Promise<McpResponse> {
    const parsed = schema.safeParse({ sessionId: SESSION_ID.slice(0, 8), ...params });
    if (!parsed.success) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.message } };
    }
    return handler(ctx(), parsed.data);
  }

  const create = (params: Record<string, unknown>) =>
    call(CreateEpicParamsSchema, handleCreateEpic, params);
  const getEpic = async (id: string) =>
    (await call(GetEpicByIdParamsSchema, handleGetEpicById, { id })).data as GetEpicByIdResponse;
  const phase = (title = 'Phase') =>
    storage.createEpicForProject(project.id, { title, kind: 'phase' });
  const remediationOf = async (source: Epic, extra: Record<string, unknown> = {}) =>
    create({
      title: 'Fix',
      kind: 'remediation',
      relation: { relatedEpicId: source.id, relation: 'related' },
      ...extra,
    });

  describe('reviewRequests on devchain_get_epic_by_id', () => {
    let clock = Date.parse('2026-03-01T00:00:00.000Z');

    /** A code review request with one dispatch; recorded_at is pinned so the order is fixed. */
    async function requestReview(
      attemptId: string,
      epics: { epicId: string; phaseRootId: string }[],
      outcome: DeliveryOutcome,
      decision?: 'approved' | 'changes_requested',
    ): Promise<GateEvent> {
      const request = await storage.runInSyncTransaction(() => {
        const row = storage.appendGateRequestInTransaction({
          projectId: project.id,
          agentId: owner.id,
          epics,
          attemptId,
          recipientIds: [reviewer.id],
        });
        if (outcome !== 'pending')
          storage.appendGateDeliveryInTransaction({
            projectId: project.id,
            requestId: row.id,
            attemptId,
            agentId: reviewer.id,
            outcome,
          });
        if (decision)
          storage.appendGateReplyInTransaction({
            projectId: project.id,
            agentId: reviewer.id,
            requestId: row.id,
            decision,
          });
        return row;
      });
      clock += 60_000;
      const recordedAt = new Date(clock).toISOString();
      sqlite
        .prepare('UPDATE gate_events SET recorded_at = ? WHERE request_id = ?')
        .run(recordedAt, request.id);
      return { ...request, recordedAt };
    }

    it('shows open and undelivered requests, also through a remediation, and omits decided and superseded ones', async () => {
      const original = await phase();
      const fixId = ((await remediationOf(original)).data as { id: string }).id;
      const onPhase = { epicId: original.id, phaseRootId: original.id };
      const onFix = { epicId: fixId, phaseRootId: original.id };

      await requestReview('decided', [onPhase], 'delivered', 'changes_requested');
      const viaFix = await requestReview('rereview', [onFix], 'delivered');
      const failed = await requestReview('failed', [onPhase], 'failed');

      const open = {
        ref: viaFix.ref,
        epicIds: [fixId],
        openFindings: [],
        senderName: 'Owner',
        recipients: ['Reviewer'],
        state: 'open',
        createdAt: viaFix.recordedAt,
      };
      const undelivered = {
        ...open,
        ref: failed.ref,
        epicIds: [original.id],
        state: 'undelivered',
        createdAt: failed.recordedAt,
      };
      expect((await getEpic(original.id)).reviewRequests).toEqual({
        items: [undelivered, open],
        total: 2,
        truncated: false,
      });
      // A remediation lists only the requests that name it.
      expect((await getEpic(fixId)).reviewRequests?.items.map((item) => item.ref)).toEqual([
        viaFix.ref,
      ]);
    });

    it('recovers one review set by ref on each epic that the request names', async () => {
      const P = await phase('P');
      const X = await phase('X');
      const R1 = ((await remediationOf(P)).data as { id: string }).id;
      const covers = (...ids: string[]) => ids.map((epicId) => ({ epicId, phaseRootId: P.id }));
      await requestReview('round-1', covers(P.id), 'delivered', 'changes_requested');
      await requestReview('round-2', covers(P.id, R1), 'delivered', 'changes_requested');
      const R2 = ((await remediationOf(P)).data as { id: string }).id;
      const round3 = await requestReview('round-3', covers(P.id, R1, R2), 'delivered');

      const set = { ref: round3.ref, epicIds: [P.id, R1, R2].sort() };
      for (const id of [P.id, R1, R2]) {
        expect((await getEpic(id)).reviewRequests?.items).toEqual([expect.objectContaining(set)]);
      }
      expect(await getEpic(X.id)).not.toHaveProperty('reviewRequests');
    });

    it('drops a request that a newer delivered request on the same phase supersedes', async () => {
      const original = await phase();
      const fixId = ((await remediationOf(original)).data as { id: string }).id;
      await requestReview('older', [{ epicId: fixId, phaseRootId: original.id }], 'delivered');
      const newer = await requestReview(
        'newer',
        [{ epicId: original.id, phaseRootId: original.id }],
        'delivered',
      );

      // The newer request does not name the remediation, but it still supersedes the older one.
      expect(await getEpic(fixId)).not.toHaveProperty('reviewRequests');
      expect((await getEpic(original.id)).reviewRequests?.items.map((item) => item.ref)).toEqual([
        newer.ref,
      ]);
    });

    it('keeps a shared request open for the phase that a later request leaves out', async () => {
      const first = await phase('P1');
      const second = await phase('P2');
      const shared = await requestReview(
        'shared',
        [
          { epicId: first.id, phaseRootId: first.id },
          { epicId: second.id, phaseRootId: second.id },
        ],
        'delivered',
      );
      const onlyFirst = await requestReview(
        'p1',
        [{ epicId: first.id, phaseRootId: first.id }],
        'delivered',
      );

      expect((await getEpic(first.id)).reviewRequests?.items.map((i) => i.ref)).toEqual([
        onlyFirst.ref,
      ]);
      expect((await getEpic(second.id)).reviewRequests?.items.map((i) => i.ref)).toEqual([
        shared.ref,
      ]);
    });

    it('returns the newest 10 with the total, and omits the field when nothing is unresolved', async () => {
      const original = await phase();
      const other = await phase('Other');
      const fixId = ((await remediationOf(original)).data as { id: string }).id;
      // A pending dispatch with no outcome reads "delivery not confirmed" and supersedes nothing.
      const refs: string[] = [];
      for (let i = 0; i < 12; i++) {
        refs.push(
          (await requestReview(`k${i}`, [{ epicId: fixId, phaseRootId: original.id }], 'pending'))
            .ref!,
        );
      }

      const page = (await getEpic(original.id)).reviewRequests;
      expect(page).toMatchObject({ total: 12, truncated: true });
      expect(page?.items.map((item) => item.ref)).toEqual(refs.reverse().slice(0, 10));
      expect(page?.items[0].state).toBe('delivery_not_confirmed');
      expect(await getEpic(other.id)).not.toHaveProperty('reviewRequests');
    });

    it('shows on each ref the names that its own request recorded, across a rename', async () => {
      const original = await phase();
      const onPhase = [{ epicId: original.id, phaseRootId: original.id }];
      await requestReview('decided', onPhase, 'delivered', 'approved');
      const before = await requestReview('before', onPhase, 'delivered');
      await storage.updateAgent(owner.id, { name: 'Owner Renamed' });
      await storage.updateAgent(reviewer.id, { name: 'Reviewer Renamed' });
      // Failed, so it does not supersede the open request before the rename.
      const after = await requestReview('after', onPhase, 'failed');

      const names = (await getEpic(original.id)).reviewRequests?.items.map(
        ({ ref, senderName, recipients }) => ({ ref, senderName, recipients }),
      );
      expect(names).toEqual([
        { ref: after.ref, senderName: 'Owner Renamed', recipients: ['Reviewer Renamed'] },
        { ref: before.ref, senderName: 'Owner', recipients: ['Reviewer'] },
      ]);
    });

    it('falls back to the live agent name when a request recorded no snapshot', async () => {
      const original = await phase();
      const request = await requestReview(
        'unnamed',
        [{ epicId: original.id, phaseRootId: original.id }],
        'delivered',
      );
      sqlite
        .prepare('UPDATE gate_events SET agent_name = NULL WHERE request_id = ?')
        .run(request.id);

      expect((await getEpic(original.id)).reviewRequests?.items[0]).toMatchObject({
        senderName: 'Owner',
        recipients: ['Reviewer'],
      });
    });

    it('keeps an out-of-track epic with an open request inaccessible', async () => {
      const track = await storage.createTrack(createTrackInput(project.id));
      const hidden = await storage.createEpicForProject(project.id, {
        title: 'Track phase',
        kind: 'phase',
        trackId: track.id,
      });
      await requestReview('hidden', [{ epicId: hidden.id, phaseRootId: hidden.id }], 'delivered');

      const result = await call(GetEpicByIdParamsSchema, handleGetEpicById, { id: hidden.id });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result)).not.toContain('reviewRequests');
    });
  });

  describe('requests and answers through devchain_send_message', () => {
    interface Side {
      trackId: string | null;
      owner: Agent;
      reviewer: Agent;
    }
    const dispatch = jest.fn();
    let main: Side;

    beforeEach(() => {
      dispatch.mockReset().mockImplementation(async (recipients: { agentId: string }[]) => ({
        results: recipients.map(({ agentId }) => ({ agentId, status: 'queued' })),
      }));
      main = { trackId: null, owner, reviewer };
    });

    /** send_message as `from`. The message pool is synthetic: it confirms each queued message. */
    async function send(from: Agent, to: Agent, review: SendMessageParams['review']) {
      const result = await handleSendMessage(
        {
          storage,
          epicsService,
          settingsService: { getMessagePoolConfigForProject: () => ({ delayMs: 0 }) } as never,
          teamsService: {} as never,
          agentMessageDelivery: { deliverAgentMessage: dispatch } as never,
          projectCommunicationService: {} as never,
          projectWriteGate: gate,
          resolveSessionContext: async () => ({ success: true, data: agentCaller(from) }),
        },
        SendMessageParamsSchema.parse({
          sessionId: SESSION_ID,
          message: 'synthetic',
          recipientAgentNames: [to.name],
          review,
        }),
      );
      await storage.runInSyncTransaction(() => {
        for (const row of storage.listGateEvents(project.id)) {
          if (row.outcome !== 'queued') continue;
          storage.appendGateDeliveryInTransaction({
            projectId: project.id,
            requestId: row.requestId!,
            attemptId: row.attemptId!,
            agentId: row.agentId!,
            outcome: 'delivered',
          });
        }
      });
      // Request states follow recorded_at, so the next request needs a later millisecond.
      const sentAt = Date.now();
      while (Date.now() === sentAt) await new Promise((resolve) => setImmediate(resolve));
      return result;
    }
    /** The ref and the covered epics of an accepted request. */
    const requested = async (side: Side, epicIds: string[]) => {
      const result = await send(side.owner, side.reviewer, { request: { epicIds } });
      if (!result.success) throw new Error(JSON.stringify(result.error));
      return (result.data as { review: { ref: string; epicIds: string[] } }).review;
    };
    const answer = (to: string, extra: Partial<Reply> = {}) =>
      send(reviewer, owner, { reply: { to, decision: 'approved', ...extra } });

    /** A phase P and its remediation R, both in the track of `side`. */
    async function phaseAndFix({ trackId, owner: creator }: Side) {
      const P = await storage.createEpicForProject(project.id, {
        title: 'Hidden phase title',
        kind: 'phase',
        trackId,
      });
      caller = agentCaller(creator);
      const R = ((await remediationOf(P)).data as { id: string }).id;
      return { P: P.id, R };
    }
    async function setStatus(epicId: string, label: string) {
      const status = await storage.findStatusByName(project.id, label);
      const { version } = await storage.getEpic(epicId);
      await storage.updateEpic(epicId, { statusId: status!.id }, version);
    }
    const statusOf = async (epicId: string) =>
      (await storage.getStatus((await storage.getEpic(epicId)).statusId)).label;
    const facts = () => storage.listGateEvents(project.id);

    describe('the review set', () => {
      it('adds the phase and its remediations that wait in the same status', async () => {
        const { P, R } = await phaseAndFix(main);
        caller = agentCaller(owner);
        const unfinished = ((await remediationOf(await storage.getEpic(P))).data as { id: string })
          .id;
        const other = (await phase('Other')).id;
        const { id: task } = await storage.createEpicForProject(project.id, {
          title: 'Task',
          parentId: P,
        });
        for (const id of [P, R, other, task]) await setStatus(id, 'Review');
        await setStatus(unfinished, 'In Progress');

        const both = [P, R].sort();
        expect((await requested(main, [R])).epicIds).toEqual(both);
        expect((await requested(main, [P.slice(0, 8)])).epicIds).toEqual(both);
        expect((await requested(main, [task])).epicIds).toEqual([task]);
        // The phase was approved before, so only the later remediation waits.
        await setStatus(P, 'Done');
        expect((await requested(main, [R])).epicIds).toEqual([R]);
      });

      it('keeps the phases that one decision returned together until that decision is settled', async () => {
        const { P, R } = await phaseAndFix(main);
        const Q = (await phase('Second')).id;
        const later = (await phase('Not in the batch')).id;
        for (const id of [P, Q, later]) await setStatus(id, 'Review');
        const batch = await requested(main, [P, Q]);
        await answer(batch.ref, { decision: 'changes_requested', findings: ['D1'] });

        // The remediation belongs to P, and Q waits for the same approval.
        await setStatus(R, 'Review');
        const all = [P, Q, R].sort();
        for (const id of [R, Q]) expect((await requested(main, [id])).epicIds).toEqual(all);

        await setStatus(Q, 'In Progress');
        expect((await requested(main, [R])).epicIds).toEqual([P, R].sort());
        await setStatus(Q, 'Review');
        const settled = await requested(main, [R]);
        await answer(settled.ref);
        expect((await requested(main, [Q])).epicIds).toEqual([Q]);
      });

      it('shows on each covered phase the open findings that the request text names', async () => {
        const { P } = await phaseAndFix(main);
        const joined = (await phase('Joins the re-review')).id;
        for (const id of [P, joined]) await setStatus(id, 'Review');
        const first = await requested(main, [P]);
        await answer(first.ref, { decision: 'changes_requested', findings: ['C1', 'D1'] });
        dispatch.mockClear();

        const { ref } = await requested(main, [P, joined]);

        expect(JSON.stringify(dispatch.mock.calls)).toContain('Open findings: C1, D1.');
        for (const id of [P, joined])
          expect((await getEpic(id)).reviewRequests?.items).toMatchObject([
            { ref, openFindings: ['C1', 'D1'] },
          ]);
      });

      it('asks again under a new ref for a task that moved to another phase', async () => {
        const { P } = await phaseAndFix(main);
        const Q = (await phase('Other phase')).id;
        const { id: task } = await storage.createEpicForProject(project.id, {
          title: 'Task',
          parentId: P,
        });
        const older = await requested(main, [task]);
        const { version } = await storage.getEpic(task);
        await storage.updateEpic(task, { parentId: Q }, version);

        const newer = await requested(main, [task]);

        expect(newer.ref).not.toBe(older.ref);
        expect((await getEpic(Q)).reviewRequests?.items.map((i) => i.ref)).toEqual([newer.ref]);
        expect(await answer(older.ref)).toMatchObject({ success: true });
      });
    });

    describe('statusName on an answer', () => {
      it('moves each epic of the set as the reviewer and reports the status', async () => {
        const { P, R } = await phaseAndFix(main);
        for (const id of [P, R]) await setStatus(id, 'Review');
        const { ref, epicIds } = await requested(main, [P]);

        expect(await answer(ref, { statusName: 'done' })).toMatchObject({
          success: true,
          data: { review: { ref, epicIds, statusName: 'Done' } },
        });

        expect(await Promise.all([P, R].map(statusOf))).toEqual(['Done', 'Done']);
        expect(
          sqlite
            .prepare(
              "SELECT DISTINCT actor_agent_id, actor_session_id FROM work_events WHERE to_status_label = 'Done'",
            )
            .all(),
        ).toEqual([{ actor_agent_id: reviewer.id, actor_session_id: SESSION_ID }]);
      });

      it('refuses an unknown status before anything is recorded', async () => {
        const { P } = await phaseAndFix(main);
        const { ref } = await requested(main, [P]);
        const before = facts();
        dispatch.mockClear();

        expect(await answer(ref, { statusName: 'Finished' })).toMatchObject({
          success: false,
          error: {
            code: 'STATUS_NOT_FOUND',
            data: {
              availableStatuses: expect.arrayContaining([
                expect.objectContaining({ name: 'Done' }),
              ]),
            },
          },
        });
        expect(facts()).toEqual(before);
        expect(dispatch).not.toHaveBeenCalled();
      });

      it('finishes a move that failed when the same answer is sent again', async () => {
        const { P, R } = await phaseAndFix(main);
        const { ref, epicIds } = await requested(main, [P]);
        const [moved, blocked] = epicIds;
        sqlite.exec(
          `CREATE TRIGGER block_move BEFORE UPDATE ON epics WHEN NEW.id = '${blocked}' BEGIN SELECT RAISE(ABORT, 'move refused'); END`,
        );
        dispatch.mockClear();

        const failed = await answer(ref, { statusName: 'Done' });
        expect(failed).toMatchObject({ success: false, error: { code: 'REVIEW_STATUS_NOT_SET' } });
        expect(failed.error?.message).toContain(blocked);
        expect(await statusOf(moved)).toBe('Done');
        expect(dispatch).not.toHaveBeenCalled();

        sqlite.exec('DROP TRIGGER block_move');
        expect(await answer(ref, { statusName: 'Done' })).toMatchObject({ success: true });
        expect(await Promise.all([P, R].map(statusOf))).toEqual(['Done', 'Done']);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(facts().filter((r) => r.fact === 'reply')).toHaveLength(1);
      });
    });

    describe('across tracks', () => {
      let feature: Side;
      beforeEach(async () => {
        const { id } = await storage.createTrack(createTrackInput(project.id));
        feature = {
          trackId: id,
          owner: await agent('Feature owner', id),
          reviewer: await agent('Feature reviewer', id),
        };
      });
      async function move(epicId: string, { trackId }: Side) {
        const { version } = await storage.getEpic(epicId);
        await epicsService.transferEpicGroup({
          parentId: epicId,
          targetTrackId: trackId,
          updates: [{ id: epicId, version, agentId: null }],
        });
      }
      const openItems = async (side: Side, epicId: string) => {
        caller = agentCaller(side.owner);
        return ((await getEpic(epicId)).reviewRequests?.items ?? []).map(
          ({ ref, state, epicIds }) => ({ ref, state, epicIds }),
        );
      };

      it.each([
        ['Main to a track', () => [main, feature] as const],
        ['a track to Main', () => [feature, main] as const],
      ])(
        'reviews a remediation that moved alone from %s on its own and does not name its phase',
        async (_name, sides) => {
          const [home, away] = sides();
          const { P, R } = await phaseAndFix(home);
          const { ref } = await requested(home, [P, R]);
          await move(R, away);
          dispatch.mockClear();

          const alone = await requested(away, [R]);

          expect(alone.epicIds).toEqual([R]);
          expect(JSON.stringify(dispatch.mock.calls)).not.toContain(P);
          expect(await openItems(away, R)).toEqual([
            { ref: alone.ref, state: 'open', epicIds: [R] },
          ]);
          expect(await openItems(home, P)).toEqual([{ ref, state: 'open', epicIds: [P] }]);
        },
      );

      it('lists only the epics that a new request can name after a batch is split', async () => {
        const { P, R } = await phaseAndFix(main);
        const Q = (await phase('Independent')).id;
        const all = [P, R, Q].sort();
        const { ref } = await requested(main, [P, Q]);
        expect(await openItems(main, Q)).toEqual([{ ref, state: 'open', epicIds: all }]);

        await move(P, feature);
        expect(await openItems(main, R)).toEqual([]);
        expect(await openItems(main, Q)).toEqual([{ ref, state: 'open', epicIds: [Q] }]);
        expect(await openItems(feature, P)).toEqual([{ ref, state: 'open', epicIds: [P] }]);

        await move(P, main);
        expect(await openItems(main, Q)).toEqual([{ ref, state: 'open', epicIds: all }]);
      });

      it('keeps an open request visible in Main after its track is removed', async () => {
        const { P, R } = await phaseAndFix(feature);
        const both = [P, R].sort();
        const { ref } = await requested(feature, [P]);
        await storage.updateTrack(feature.trackId!, { status: 'removing' });
        await storage.runInSyncTransaction(() =>
          storage.deleteTrackStackInTransaction(feature.trackId!),
        );
        expect(await openItems(main, R)).toEqual([{ ref, state: 'open', epicIds: both }]);

        const newer = await requested(main, [P]);
        expect((await openItems(main, R)).map((item) => item.ref)).toEqual([newer.ref]);
        await answer(newer.ref);
        expect(await openItems(main, R)).toEqual([]);
      });

      it('still reviews a remediation whose original was deleted', async () => {
        const { P, R } = await phaseAndFix(main);
        await storage.deleteEpic(P);
        const { ref } = await requested(main, [R]);

        expect(facts().find((row) => row.fact === 'request_epic')?.phaseRootId).toBe(P);
        expect(await openItems(main, R)).toEqual([{ ref, state: 'open', epicIds: [R] }]);
      });

      it('takes the late answer of a reviewer and leaves an epic that moved away alone', async () => {
        const { P, R } = await phaseAndFix(main);
        const { ref } = await requested(main, [P, R]);
        await move(R, feature);

        expect(await answer(ref, { statusName: 'Done' })).toMatchObject({ success: true });
        expect(await openItems(main, P)).toEqual([]);
        expect(await Promise.all([P, R].map(statusOf))).toEqual(['Done', 'Proposed']);
      });
    });
  });
});
