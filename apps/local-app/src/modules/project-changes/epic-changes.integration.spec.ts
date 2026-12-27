import { randomUUID } from 'node:crypto';
import { createTrackInput } from '../../../test/factories/track';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  seedRemoteProject,
  type SeededRemoteProject,
} from '../../common/test/remote-project.fixture';
import { CommittedEventStore } from '../events/services/committed-event.store';
import type { PreparedEvent } from '../events/services/durable-event-registry.service';
import { EventsService } from '../events/services/events.service';
import { EpicsService } from '../epics/services/epics.service';
import { McpService } from '../mcp/services/mcp.service';
import { ProjectReplicaApplier } from '../remotes/replica/project-replica.applier';
import { ProjectReplicaBuilder } from '../remotes/replica/project-replica.builder';
import { SettingsService } from '../settings/services/settings.service';
import { TransactionRunner } from '../storage/db/transaction-runner';
import type { Epic } from '../storage/models/domain.models';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { matchesTrack } from './project-change-groups';
import { ProjectChangeJournal } from './project-change-journal';

// Commit order, savepoints and cascades need real transactions. The full module graph also
// proves that the event store and the storage delegates share one journal.
describe('Epic changes in the project change journal', () => {
  let api: ApiTestApp;
  let epics: EpicsService;
  let journal: ProjectChangeJournal;
  let runner: TransactionRunner;
  let seed: SeededRemoteProject;
  let start: { generation: string; head: number };
  const seededProjects: string[] = [];

  beforeAll(async () => {
    api = await createApiTestApp();
    epics = api.app.get(EpicsService);
    journal = api.app.get(ProjectChangeJournal);
    runner = api.app.get(TransactionRunner);
  });

  afterAll(() => api.close());

  beforeEach(() => {
    seed = seedProject();
    mark();
  });

  // The tests share one app. Above 16 projects with changes, each one keeps fewer entries.
  afterEach(() => {
    for (const projectId of seededProjects.splice(0)) journal.forget(projectId);
  });

  function seedProject(): SeededRemoteProject {
    const project = seedRemoteProject(api.sqlite);
    seededProjects.push(project.projectId);
    // The fixture reuses one workspace name, which must be unique in an instance.
    api.sqlite
      .prepare('UPDATE project_workspaces SET name = id WHERE id = ?')
      .run(project.workspaceId);
    return project;
  }

  function mark() {
    const { generation, head } = journal.readAfter(seed.projectId, null, 0);
    start = { generation, head };
  }

  /** The entries since the last `mark`, without the journal stamps. */
  function recorded() {
    const { position, entries } = journal.readAfter(seed.projectId, start.generation, start.head);
    expect(position).toBe('ok');
    return entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
  }

  const epicEntry = (ref: string, rest: Record<string, unknown>) => ({
    kind: 'epic',
    ref,
    trackId: null,
    ...rest,
  });
  const updated = (ref: string, changes: Record<string, [string | null, string | null]>) =>
    epicEntry(ref, {
      code: 'updated',
      changes: Object.fromEntries(
        Object.entries(changes).map(([field, [before, after]]) => [field, { before, after }]),
      ),
    });

  function updatedEvent(epic: Epic, changes: PreparedEvent<'epic.updated'>['payload']['changes']) {
    return api.app.get(EventsService).prepareCommitted('epic.updated', {
      epicId: epic.id,
      projectId: epic.projectId,
      trackId: epic.trackId,
      parentId: epic.parentId,
      version: epic.version,
      epicTitle: epic.title,
      changes,
    });
  }
  const statusEvent = (current: Epic, previous: Epic) =>
    updatedEvent(current, {
      statusId: { previous: previous.statusId, current: current.statusId },
    });

  it('records a created epic with its initial fields', async () => {
    const child = await epics.createEpic({
      projectId: seed.projectId,
      title: 'Private title',
      description: 'Private text',
      statusId: seed.statusIds[1],
      parentId: seed.rootEpicId,
      agentId: seed.memberAgentId,
      data: null,
      tags: [],
    });
    const root = await epics.createEpic({
      projectId: seed.projectId,
      title: 'Phase',
      description: null,
      statusId: seed.statusIds[0],
      parentId: null,
      agentId: null,
      kind: 'phase',
      data: null,
      tags: [],
    });
    expect(recorded()).toEqual([
      epicEntry(child.id, {
        code: 'created',
        changes: {
          status: { before: null, after: seed.statusIds[1] },
          assignee: { before: null, after: seed.memberAgentId },
          parent: { before: null, after: seed.rootEpicId },
        },
      }),
      epicEntry(root.id, {
        code: 'created',
        changes: {
          status: { before: null, after: seed.statusIds[0] },
          kind: { before: null, after: 'phase' },
        },
      }),
    ]);
    expect(JSON.stringify(recorded())).not.toContain('Private');
  });

  it.each<{
    name: string;
    input: (s: SeededRemoteProject) => Parameters<EpicsService['updateEpic']>[1];
    entry: (s: SeededRemoteProject) => Record<string, unknown> | null;
  }>([
    {
      name: 'a status change',
      input: (s) => ({ statusId: s.statusIds[1] }),
      entry: (s) => updated(s.spareEpicId, { status: [s.statusIds[0], s.statusIds[1]] }),
    },
    {
      name: 'an assignee change',
      input: (s) => ({ agentId: s.memberAgentId }),
      entry: (s) => updated(s.spareEpicId, { assignee: [null, s.memberAgentId] }),
    },
    {
      name: 'a status and assignee change with a new title as one entry with an edit',
      input: (s) => ({ statusId: s.statusIds[1], agentId: s.memberAgentId, title: 'New' }),
      entry: (s) => ({
        ...updated(s.spareEpicId, {
          status: [s.statusIds[0], s.statusIds[1]],
          assignee: [null, s.memberAgentId],
        }),
        counters: { edits: 1 },
      }),
    },
    {
      name: 'a status change with the same assignee without an edit',
      input: (s) => ({ statusId: s.statusIds[1], agentId: null }),
      entry: (s) => updated(s.spareEpicId, { status: [s.statusIds[0], s.statusIds[1]] }),
    },
    {
      name: 'a new parent',
      input: (s) => ({ parentId: s.rootEpicId }),
      entry: (s) => updated(s.spareEpicId, { parent: [null, s.rootEpicId] }),
    },
    {
      name: 'a new kind',
      input: () => ({ kind: 'phase' }),
      entry: (s) => updated(s.spareEpicId, { kind: [null, 'phase'] }),
    },
    {
      name: 'a title and description edit as one count',
      input: () => ({ title: 'Private title', description: 'Private text' }),
      entry: (s) => epicEntry(s.spareEpicId, { code: 'edited', counters: { edits: 1 } }),
    },
    {
      name: 'a tag-only write as an edit',
      input: () => ({ tags: ['Phase:1'] }),
      entry: (s) => epicEntry(s.spareEpicId, { code: 'edited', counters: { edits: 1 } }),
    },
    {
      name: 'new required skills as an edit',
      input: () => ({ skillsRequired: ['source/skill'] }),
      entry: (s) => epicEntry(s.spareEpicId, { code: 'edited', counters: { edits: 1 } }),
    },
    {
      name: 'nothing for the same assignee',
      input: () => ({ agentId: null }),
      entry: () => null,
    },
  ])('records $name', async ({ input, entry }) => {
    await epics.updateEpic(seed.spareEpicId, input(seed), 1);
    const expected = entry(seed);
    expect(recorded()).toEqual(expected ? [expected] : []);
  });

  it('records the edits of a write without an event, but no internal data', async () => {
    const id = seed.spareEpicId;
    const edited = epicEntry(id, { code: 'edited', counters: { edits: 1 } });
    const writes: Array<[Parameters<typeof api.storage.updateEpic>[1], object[]]> = [
      [{ tags: ['one', 'two'] }, [edited]],
      [{ tags: ['two', 'one'] }, []],
      [{ description: 'Private text' }, [edited]],
      [{ skillsRequired: ['source/skill'] }, [edited]],
      [{ data: { internal: true } }, []],
      [
        { statusId: seed.statusIds[1], title: 'Private title' },
        [
          {
            ...updated(id, { status: [seed.statusIds[0], seed.statusIds[1]] }),
            counters: { edits: 1 },
          },
        ],
      ],
    ];
    for (const [index, [input, entries]] of writes.entries()) {
      mark();
      await api.storage.updateEpic(id, input, index + 1);
      expect({ input, entries: recorded() }).toEqual({ input, entries });
    }
  });

  describe('with a status of another project', () => {
    let foreign: SeededRemoteProject;

    beforeEach(() => {
      foreign = seedProject();
    });

    /** No write accepts such a status now, but a stored epic can hold one. */
    const holdForeignStatus = () =>
      api.sqlite
        .prepare('UPDATE epics SET status_id = ? WHERE id = ?')
        .run(foreign.statusIds[0], seed.spareEpicId);

    it.each<[string, () => Promise<unknown>]>([
      [
        'an update',
        async () => {
          const response = await api.app.inject({
            method: 'PUT',
            url: `/api/epics/${seed.spareEpicId}`,
            payload: { statusId: foreign.statusIds[0], title: 'Refused', version: 1 },
          });
          expect(response.statusCode).toBe(400);
          return response.json();
        },
      ],
      [
        'a direct creation',
        () =>
          api.storage
            .createEpic({
              projectId: seed.projectId,
              title: 'Refused',
              description: null,
              statusId: foreign.statusIds[0],
              data: null,
              tags: [],
            })
            .catch((error: unknown) => error),
      ],
    ])('refuses %s and changes nothing', async (_name, write) => {
      const rows = () => ({
        epics: api.sqlite.prepare('SELECT * FROM epics WHERE project_id = ?').all(seed.projectId),
        events: api.sqlite.prepare('SELECT count(*) AS count FROM events').get(),
      });
      const before = rows();
      expect(await write()).toMatchObject({
        message: 'Status must belong to the target project.',
      });
      expect(rows()).toEqual(before);
      expect(recorded()).toEqual([]);
    });

    it('keeps an epic that holds one editable and records no foreign ID', async () => {
      holdForeignStatus();
      const id = seed.spareEpicId;
      const edited = epicEntry(id, { code: 'edited', counters: { edits: 1 } });

      await epics.updateEpic(id, { title: 'New title' }, 1);
      expect(recorded()).toEqual([edited]);
      mark();
      await epics.updateEpic(id, { statusId: foreign.statusIds[0], title: 'Newer title' }, 2);
      expect(recorded()).toEqual([edited]);
      mark();
      await epics.updateEpic(id, { statusId: foreign.statusIds[0] }, 3);
      expect(recorded()).toEqual([]);
      await epics.updateEpic(id, { statusId: seed.statusIds[1] }, 4);
      expect(recorded()).toEqual([updated(id, { status: [null, seed.statusIds[1]] })]);
    });

    it('records a replacement of the foreign status as an edit', async () => {
      holdForeignStatus();
      const [from, to] = foreign.statusIds;
      const own = journal.readAfter(foreign.projectId, null, 0);

      expect(await api.storage.updateEpicsStatus(from, to)).toBe(4);
      expect(recorded()).toEqual([
        epicEntry(seed.spareEpicId, { code: 'edited', counters: { edits: 1 } }),
      ]);
      const { entries } = journal.readAfter(foreign.projectId, own.generation, own.head);
      expect(entries).toHaveLength(3);
      for (const { changes } of entries) {
        expect(changes).toEqual({ status: { before: from, after: to } });
      }
    });
  });

  it('keeps the ID of a deleted status', async () => {
    const { id: deleted } = await api.storage.createStatus({
      projectId: seed.projectId,
      label: 'Short-lived',
      color: '#000',
      position: 3,
    });
    const epic = await api.storage.getEpic(seed.spareEpicId);
    await api.storage.runInSyncTransaction(() => {
      api.storage.deleteStatusInTransaction(deleted);
      api.app
        .get(CommittedEventStore)
        .appendInCurrentTransaction(statusEvent(epic, { statusId: deleted } as Epic));
    });
    expect(recorded()).toEqual([updated(epic.id, { status: [deleted, epic.statusId] })]);
  });

  it('records a deleted group with one entry per epic', async () => {
    await epics.deleteEpic(seed.rootEpicId);
    expect(recorded()).toEqual([
      epicEntry(seed.childEpicId, { code: 'deleted' }),
      epicEntry(seed.rootEpicId, { code: 'deleted' }),
    ]);
  });

  describe('relations', () => {
    type Relation = 'related' | 'blocks' | 'blocked_by';
    const relationEntry = (
      ref: string,
      reason: 'set' | 'removed',
      relation: Relation,
      peer: string,
    ) => ({
      kind: 'relation',
      code: 'relation_changed',
      reason,
      ref,
      trackId: null,
      related: { peer },
      details: { relation, ...(relation !== 'related' && { blocks: true }) },
    });
    const setRelation = (
      epicId: string,
      relatedEpicId: string,
      type: Relation,
      acceptedRouteEffect?: { sourceEpicId: string; targetEpicId: string },
    ) => api.storage.setEpicRelation({ epicId, relatedEpicId, type, acceptedRouteEffect });

    it('records a relation of the agent tools once when it is set and once when it is removed', async () => {
      const { spareEpicId: epicId, childEpicId: relatedEpicId } = seed;
      const sessionId = randomUUID();
      const now = new Date().toISOString();
      api.sqlite
        .prepare(
          `INSERT INTO sessions (id, agent_id, tmux_session_id, status, started_at, created_at, updated_at)
           VALUES (?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(sessionId, seed.leadAgentId, sessionId, now, now, now);
      const call = async (tool: 'set' | 'delete', input: object = {}) =>
        expect(
          await api.app.get(McpService).handleToolCall(`devchain_epic_relations_${tool}`, {
            sessionId,
            epicId,
            relatedEpicId,
            ...input,
          }),
        ).toMatchObject({ success: true });

      await call('set', { relation: 'blocks' });
      await call('set', { relation: 'blocks' });
      await call('delete');
      await call('delete');
      expect(recorded()).toEqual([
        relationEntry(epicId, 'set', 'blocks', relatedEpicId),
        relationEntry(epicId, 'removed', 'blocks', relatedEpicId),
      ]);
    });

    it('records each relation of a new epic once', async () => {
      const { spareEpicId, childEpicId } = seed;
      const { id } = await epics.createEpicForProject(seed.projectId, {
        title: 'Private title',
        relations: [
          { relatedEpicId: spareEpicId, relation: 'blocked_by' },
          { relatedEpicId: childEpicId, relation: 'related' },
        ],
      });
      const entries = recorded();
      expect(entries.filter(({ kind }) => kind === 'relation')).toEqual([
        relationEntry(id, 'set', 'blocked_by', spareEpicId),
        relationEntry(id, 'set', 'related', childEpicId),
      ]);
      expect(entries).toHaveLength(3);
    });

    it('records the end of a relation that another one replaces', async () => {
      const { spareEpicId: spare, peerEpicId: peer, rootEpicId: root } = seed;
      await setRelation(spare, peer, 'blocks');
      // Seen from the other epic, which is the blocked one.
      await setRelation(peer, spare, 'related');
      expect(recorded()).toEqual([
        relationEntry(spare, 'set', 'blocks', peer),
        relationEntry(peer, 'removed', 'blocked_by', spare),
        relationEntry(peer, 'set', 'related', spare),
      ]);

      mark();
      // An epic routes its time to one target, so this write also removes the pair above.
      await setRelation(peer, root, 'related', { sourceEpicId: peer, targetEpicId: spare });
      expect(recorded()).toEqual([
        relationEntry(peer, 'set', 'related', root),
        relationEntry(peer, 'removed', 'related', spare),
      ]);
    });

    it('gives a relation between Main and a track to the readers of both', async () => {
      const track = await api.storage.createTrack(createTrackInput(seed.projectId));
      const { id } = await api.storage.createEpicForProject(seed.projectId, {
        title: 'On the track',
        trackId: track.id,
      });
      mark();
      await setRelation(id, seed.spareEpicId, 'blocks');
      expect(recorded()).toEqual([
        {
          ...relationEntry(id, 'set', 'blocks', seed.spareEpicId),
          trackId: track.id,
          otherTrackIds: [null],
        },
      ]);
    });

    it('adds no relation entry when an epic with relations is deleted', async () => {
      await setRelation(seed.spareEpicId, seed.childEpicId, 'blocks');
      mark();
      await epics.deleteEpic(seed.spareEpicId);
      expect(recorded()).toEqual([epicEntry(seed.spareEpicId, { code: 'deleted' })]);
    });

    describe('that end with a deleted epic', () => {
      let other: SeededRemoteProject;
      let otherStart: { generation: string; head: number };

      beforeEach(() => {
        other = seedProject();
        api.sqlite
          .prepare('UPDATE projects SET workspace_id = ? WHERE id = ?')
          .run(seed.workspaceId, other.projectId);
      });

      const markBoth = () => {
        mark();
        otherStart = journal.readAfter(other.projectId, null, 0);
      };
      const recordedInOther = () => {
        const { generation, head } = otherStart;
        const { position, entries } = journal.readAfter(other.projectId, generation, head);
        expect(position).toBe('ok');
        return entries.map(({ seq: _seq, at: _at, ...entry }) => entry);
      };
      const ended = (ref: string, relation: Relation) =>
        relationEntry(ref, 'removed', relation, 'other_project');

      it('tells the other project about its own epic only', async () => {
        await setRelation(seed.spareEpicId, other.spareEpicId, 'blocks');
        markBoth();
        await epics.deleteEpic(seed.spareEpicId);
        expect(recorded()).toEqual([epicEntry(seed.spareEpicId, { code: 'deleted' })]);
        expect(recordedInOther()).toEqual([ended(other.spareEpicId, 'blocked_by')]);
      });

      it('covers the sub-epics that go with their parent, but not a relation among them', async () => {
        const { id: secondChild } = await api.storage.createEpicForProject(seed.projectId, {
          title: 'Second child',
          parentId: seed.rootEpicId,
        });
        await setRelation(seed.childEpicId, secondChild, 'blocks');
        await setRelation(seed.childEpicId, other.spareEpicId, 'blocked_by');
        markBoth();
        await epics.deleteEpic(seed.rootEpicId);
        expect(recorded().map(({ kind, code }) => `${kind} ${code}`)).toEqual(
          Array(3).fill('epic deleted'),
        );
        expect(recordedInOther()).toEqual([ended(other.spareEpicId, 'blocks')]);
      });

      it('tells the other project when the whole project is deleted', async () => {
        await setRelation(seed.childEpicId, other.spareEpicId, 'blocks');
        await setRelation(other.peerEpicId, seed.spareEpicId, 'related');
        markBoth();
        api.sqlite
          .prepare('DELETE FROM integration_connections WHERE project_id = ?')
          .run(seed.projectId);
        await api.storage.deleteProject(seed.projectId);
        const entries = recordedInOther();
        expect(entries).toHaveLength(2);
        expect(entries).toEqual(
          expect.arrayContaining([
            ended(other.spareEpicId, 'blocked_by'),
            ended(other.peerEpicId, 'related'),
          ]),
        );
      });

      it('tells the readers of another track of the same project', async () => {
        const track = await api.storage.createTrack(createTrackInput(seed.projectId));
        const { id: onTrack } = await api.storage.createEpicForProject(seed.projectId, {
          title: 'On the track',
          trackId: track.id,
        });
        await setRelation(onTrack, seed.spareEpicId, 'blocks');
        mark();
        await epics.deleteEpic(onTrack);
        const { entries } = journal.readAfter(seed.projectId, start.generation, start.head);
        const seenBy = (filter: string) =>
          entries
            .filter((entry) => matchesTrack(entry, filter))
            .map(({ seq: _seq, at: _at, ...entry }) => entry);
        expect(seenBy('main')).toEqual([
          relationEntry(seed.spareEpicId, 'removed', 'blocked_by', onTrack),
        ]);
        expect(seenBy(track.id)).toEqual([
          { ...epicEntry(onTrack, { code: 'deleted' }), trackId: track.id },
        ]);
      });
    });

    it('records nothing for a refused relation', async () => {
      await expect(setRelation(seed.rootEpicId, seed.childEpicId, 'blocks')).rejects.toThrow();
      expect(recorded()).toEqual([]);
    });
  });

  it('records a move between Main and a track with both scopes', async () => {
    const track = await api.storage.createTrack({
      projectId: seed.projectId,
      name: 'Review',
      slug: 'review',
      branch: 'track/review',
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
      status: 'active',
    });
    const updates = [{ id: seed.peerEpicId, version: 1, agentId: null }];
    await epics.transferEpicGroup({
      parentId: seed.peerEpicId,
      targetTrackId: track.id,
      updates,
    });
    expect(recorded()).toEqual([
      { ...updated(seed.peerEpicId, { track: [null, track.id] }), trackId: track.id },
    ]);
  });

  it('records each unassigned child of an auto-clean status after its parent', async () => {
    await api.app.get(SettingsService).setAutoCleanStatusIds(seed.projectId, [seed.statusIds[2]]);
    const children = [
      await epics.updateEpic(seed.childEpicId, { agentId: seed.memberAgentId }, 1),
      await epics.createEpic({
        projectId: seed.projectId,
        title: 'Second child',
        description: null,
        statusId: seed.statusIds[0],
        parentId: seed.rootEpicId,
        agentId: seed.leadAgentId,
        data: null,
        tags: [],
      }),
    ].sort((left, right) => (left.id < right.id ? -1 : 1));
    mark();

    await epics.updateEpic(seed.rootEpicId, { statusId: seed.statusIds[2] }, 1);
    expect(recorded()).toEqual([
      updated(seed.rootEpicId, {
        status: [seed.statusIds[0], seed.statusIds[2]],
        assignee: [seed.leadAgentId, null],
      }),
      ...children.map(({ id, agentId }) => updated(id, { assignee: [agentId, null] })),
    ]);
  });

  it('records each epic that an agent deletion unassigns', async () => {
    for (const id of [seed.peerEpicId, seed.spareEpicId]) {
      await epics.updateEpic(id, { agentId: seed.memberAgentId }, 1);
    }
    mark();
    await api.storage.deleteAgent(seed.memberAgentId, { presets: 'keep' });
    // The deletion also records the agent and its teams.
    const entries = recorded().filter(({ kind }) => kind === 'epic');
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining(
        [seed.peerEpicId, seed.spareEpicId].map((id) =>
          updated(id, { assignee: [seed.memberAgentId, null] }),
        ),
      ),
    );
  });

  it('records each epic of a bulk status replacement', async () => {
    const moved = await api.storage.updateEpicsStatus(seed.statusIds[0], seed.statusIds[2]);
    expect(moved).toBe(3);
    const entries = recorded();
    expect(entries).toHaveLength(3);
    expect(entries).toEqual(
      expect.arrayContaining(
        [seed.rootEpicId, seed.peerEpicId, seed.spareEpicId].map((id) =>
          updated(id, { status: [seed.statusIds[0], seed.statusIds[2]] }),
        ),
      ),
    );
  });

  it('records one text-free entry for a comment from MCP, REST and a guest', async () => {
    const agentSession = randomUUID();
    const now = new Date().toISOString();
    api.sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, tmux_session_id, started_at, created_at, updated_at)
         VALUES (?, ?, 'running', ?, ?, ?, ?)`,
      )
      .run(agentSession, seed.memberAgentId, agentSession, now, now, now);
    jest.mocked(api.app.get(TerminalIOService)).checkSession.mockResolvedValue('alive');
    const guest = await api.storage.createGuest(
      {
        projectId: seed.projectId,
        name: 'Visitor',
        description: null,
        tmuxSessionId: randomUUID(),
        lastSeenAt: now,
      },
      '123 $0 1700000000',
    );
    const content = 'Private comment';
    const mcp = api.app.get(McpService);
    for (const sessionId of [agentSession, guest.id]) {
      expect(
        await mcp.handleToolCall('devchain_add_epic_comment', {
          sessionId,
          epicId: seed.peerEpicId,
          content,
        }),
      ).toMatchObject({ success: true });
    }
    const rest = await api.app.inject({
      method: 'POST',
      url: `/api/epics/${seed.peerEpicId}/comments`,
      payload: { authorName: 'User', content },
    });
    expect(rest.statusCode).toBe(201);

    const { items } = await api.storage.listEpicComments(seed.peerEpicId);
    const entries = recorded();
    expect(items).toHaveLength(3);
    expect(entries).toHaveLength(3);
    expect(entries).toEqual(
      expect.arrayContaining(
        items.map(({ id }) =>
          epicEntry(seed.peerEpicId, {
            code: 'comment_added',
            counters: { comments: 1 },
            related: { commentId: id },
          }),
        ),
      ),
    );
  });

  it('keeps commit order when the announcements run in the other order', async () => {
    const events = api.app.get(EventsService);
    const announced: string[] = [];
    const prepared = new Map<string, PreparedEvent>();
    const write = (id: string) =>
      api.storage.updateEpic(id, { statusId: seed.statusIds[1] }, 1, (current, previous) => {
        const event = statusEvent(current, previous);
        prepared.set(id, event);
        return event;
      });
    const announce = (id: string) => {
      events.emitCommitted(prepared.get(id)!);
      announced.push(id);
    };
    const first = write(seed.peerEpicId);
    const second = write(seed.spareEpicId);
    await second;
    announce(seed.spareEpicId);
    await first;
    announce(seed.peerEpicId);

    expect(announced).toEqual([seed.spareEpicId, seed.peerEpicId]);
    expect(recorded().map(({ ref }) => ref)).toEqual([seed.peerEpicId, seed.spareEpicId]);
  });

  it('records only what a transaction commits', async () => {
    const write = (id: string) =>
      api.storage.updateEpicInTransaction(id, { statusId: seed.statusIds[2] }, 1, statusEvent);
    const fail = () => {
      throw new Error('stop');
    };
    await expect(
      runner.runImmediateQueued(() => {
        write(seed.peerEpicId);
        fail();
      }),
    ).rejects.toThrow('stop');
    expect(recorded()).toEqual([]);

    await runner.runImmediateQueued(() => {
      write(seed.peerEpicId);
      expect(() =>
        runner.runInSavepoint(() => {
          write(seed.spareEpicId);
          fail();
        }),
      ).toThrow('stop');
    });
    expect(recorded().map(({ ref }) => ref)).toEqual([seed.peerEpicId]);
  });

  it('keeps a write in a transaction without an owner and starts a new generation', async () => {
    const epic = await api.storage.getEpic(seed.peerEpicId);
    const event = updatedEvent(epic, {
      statusId: { previous: seed.statusIds[0], current: seed.statusIds[1] },
    });
    runner.runImmediate(() => api.app.get(CommittedEventStore).appendInCurrentTransaction(event));
    expect(api.sqlite.prepare('SELECT id FROM events WHERE id = ?').get(event.id)).toBeDefined();
    expect(journal.readAfter(seed.projectId, start.generation, start.head)).toMatchObject({
      position: 'other_generation',
      reason: 'continuity_lost',
      head: 0,
    });
  });

  it('records 604 status or assignment steps from 659 updates that repeat unchanged assignees', async () => {
    const epic = await api.storage.getEpic(seed.peerEpicId);
    const status = { previous: seed.statusIds[0], current: seed.statusIds[1] };
    const assignee = { previous: seed.leadAgentId, current: seed.memberAgentId };
    const same = { previous: seed.leadAgentId, current: seed.leadAgentId };
    const shapes = [
      [270, { statusId: status, agentId: assignee }],
      [40, { agentId: assignee }],
      [294, { statusId: status, agentId: same }],
      [17, { agentId: same }],
      [38, { title: { previous: 'Old', current: 'New' } }],
    ] as const;
    const updates = shapes.flatMap(([count, changes]) =>
      Array.from({ length: count }, () => changes),
    );
    expect(updates).toHaveLength(659);
    expect(updates.filter((changes) => 'agentId' in changes)).toHaveLength(621);

    const store = api.app.get(CommittedEventStore);
    await runner.runImmediateQueued(() => {
      for (const changes of updates) store.appendInCurrentTransaction(updatedEvent(epic, changes));
    });
    const entries = [];
    let after = start.head;
    for (;;) {
      const page = journal.readAfter(seed.projectId, start.generation, after).entries;
      if (page.length === 0) break;
      entries.push(...page);
      after = page[page.length - 1].seq;
    }
    const steps = entries.filter(({ code }) => code === 'updated');
    expect(steps).toHaveLength(604);
    expect(steps.filter(({ changes }) => changes?.status)).toHaveLength(564);
    expect(steps.filter(({ changes }) => changes?.assignee)).toHaveLength(310);
    expect(entries.filter(({ code }) => code === 'edited')).toHaveLength(38);
    expect(entries).toHaveLength(642);
  });

  it('records nothing when a replica changes the rows of a mirror', async () => {
    const built = await new ProjectReplicaBuilder(api.storage).build({
      projectIds: [seed.projectId],
      scope: 'detach',
    });
    if (!built.ok) throw new Error(JSON.stringify(built.errors));
    const row = built.replica.tables.epics.find(({ id }) => id === seed.peerEpicId)!;
    row.status_id = seed.statusIds[1];
    row.version += 1;
    const [summary] = await api.app
      .get(ProjectReplicaApplier)
      .apply(built.replica, { mode: 'full', remoteId: null, cursor: null });
    expect(summary.changedEpicIds).toContain(seed.peerEpicId);
    expect((await api.storage.getEpic(seed.peerEpicId)).statusId).toBe(seed.statusIds[1]);
    expect(recorded()).toEqual([]);
  });
});
