import {
  handleListEpics,
  handleListAssignedEpicsTasks,
  handleCreateEpic,
  handleGetEpicById,
  handleListEpicRelations,
  handleListEpicRelationCandidates,
  handleSetEpicRelation,
  handleDeleteEpicRelation,
  handleAddEpicComment,
  handleUpdateEpic,
  handleDeleteEpic,
} from './epic-tools';
import type { EpicToolContext } from './epic-context';
import type {
  AgentSessionContext,
  GetEpicByIdResponse,
  ListAssignedEpicsTasksResponse,
  ListEpicsResponse,
  McpResponse,
} from '../../dtos/mcp.dto';
import {
  AppError,
  NotFoundError,
  OptimisticLockError,
  RelationConfirmationRequiredError,
  ValidationError,
  ForbiddenError,
  DescriptionEditNotFoundError,
  DescriptionEditAmbiguousError,
  IndexedRelationError,
  RelationRouteConflictError,
} from '../../../../common/errors/error-types';
import { ServiceUnavailableError } from '../../../../common/errors/service-unavailable.error';
import { JiraProviderError } from '../../../external-integrations/errors/external-provider.errors';

/** `McpResponse.data` is `unknown` by design; tests state the payload they expect. */
function dataOf<T>(result: McpResponse): T {
  return result.data as T;
}

jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

jest.mock('../utils/resolve-epic-id', () => ({
  resolveEpicId: jest
    .fn()
    .mockImplementation(async (_storage: unknown, _projectId: string, id: string) => ({
      success: true,
      data: { epicId: id },
    })),
}));

jest.mock('../mappers/dto-mappers', () => {
  const actual =
    jest.requireActual<typeof import('../mappers/dto-mappers')>('../mappers/dto-mappers');
  return {
    ...actual,
    mapStatusSummary: jest.fn().mockImplementation((s) => ({
      id: s.id,
      label: s.label,
      color: s.color,
      position: s.position,
    })),
    mapEpicSummary: jest.fn().mockImplementation((e) => ({
      id: e.id,
      title: e.title,
      description: e.description ?? null,
      parentId: e.parentId,
      agentId: e.agentId,
      agentName: e.agentName,
      version: e.version,
      tags: e.tags || [],
    })),
    mapEpicChild: jest.fn().mockImplementation((e) => ({ id: e.id, title: e.title })),
    mapEpicComment: jest.fn().mockImplementation((c) => ({
      id: c.id,
      content: c.content,
      authorName: c.authorName,
      createdAt: c.createdAt,
    })),
  };
});

const { resolveEpicId: resolveEpicIdMock } = jest.requireMock('../utils/resolve-epic-id') as {
  resolveEpicId: jest.Mock;
};

const PROJECT_ID = '00000000-0000-0000-0000-000000000001';
const AGENT_ID = '00000000-0000-0000-0000-000000000002';
const AGENT_NAME = 'Agent-A';
const SESSION_ID = '00000000-0000-0000-0000-000000000003';
const EPIC_ID = '00000000-0000-0000-0000-000000000004';
const STATUS_ID = '00000000-0000-0000-0000-000000000005';
const COMMENT_ID = '00000000-0000-0000-0000-000000000006';
const RELATED_ID = '00000000-0000-0000-0000-000000000007';

function makeAgentCtx(): AgentSessionContext {
  return {
    type: 'agent',
    session: {
      id: SESSION_ID,
      agentId: AGENT_ID,
      status: 'active',
      startedAt: '2024-01-01T00:00:00Z',
    },
    agent: { id: AGENT_ID, name: AGENT_NAME, projectId: PROJECT_ID, trackId: null },
    project: { id: PROJECT_ID, name: 'Test Project', rootPath: '/tmp/test' },
  };
}

function makeStorageMock() {
  return {
    listWorktrees: jest.fn().mockResolvedValue([]),
    listExternalTaskLinksForEpic: jest.fn().mockResolvedValue([]),
    listAgents: jest.fn().mockResolvedValue({
      items: [
        {
          id: AGENT_ID,
          name: AGENT_NAME,
          profileId: 'p1',
          providerConfigId: 'config-1',
          description: null,
        },
      ],
      total: 1,
    }),
    listGuests: jest.fn().mockResolvedValue([]),
    getAgent: jest
      .fn()
      .mockResolvedValue({ id: AGENT_ID, name: AGENT_NAME, projectId: PROJECT_ID }),
    getAgentByName: jest.fn().mockResolvedValue({
      id: AGENT_ID,
      name: AGENT_NAME,
      projectId: PROJECT_ID,
      profileId: 'p1',
      providerConfigId: 'config-1',
      description: null,
      profile: { id: 'p1', name: 'Profile', instructions: '' },
    }),
    getProfileProviderConfig: jest.fn().mockResolvedValue({
      id: 'config-1',
      name: 'Claude Sonnet',
    }),
    listAssignedEpics: jest.fn().mockResolvedValue({
      items: [],
      total: 0,
      limit: 100,
      offset: 0,
    }),
    listStatuses: jest.fn().mockResolvedValue({
      items: [{ id: STATUS_ID, label: 'New', color: '#ccc', position: 0, projectId: PROJECT_ID }],
    }),
    listProjectEpics: jest.fn().mockResolvedValue({
      items: [
        {
          id: EPIC_ID,
          title: 'Test Epic',
          statusId: STATUS_ID,
          parentId: null,
          agentId: null,
          agentName: null,
          version: 1,
          tags: [],
        },
      ],
      total: 1,
      limit: 100,
      offset: 0,
    }),
    findStatusByName: jest.fn().mockImplementation(async (_projectId: string, name: string) => {
      if (name.toLowerCase() === 'new')
        return { id: STATUS_ID, label: 'New', color: '#ccc', position: 0, projectId: PROJECT_ID };
      return null;
    }),
    listSubEpics: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    listSubEpicsForParents: jest.fn().mockResolvedValue(new Map()),
    createEpicComment: jest.fn().mockResolvedValue({
      id: COMMENT_ID,
      epicId: EPIC_ID,
      content: 'Test',
      authorName: AGENT_NAME,
      createdAt: '2024-01-01T00:00:00Z',
    }),
    getEpic: jest.fn().mockResolvedValue({
      id: EPIC_ID,
      projectId: PROJECT_ID,
      title: 'Test Epic',
      description: 'desc',
      statusId: STATUS_ID,
      parentId: null,
      agentId: AGENT_ID,
      version: 1,
      tags: ['tag1'],
      data: null,
      skillsRequired: null,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    }),
    getStatus: jest.fn().mockResolvedValue({
      id: STATUS_ID,
      label: 'New',
      color: '#ccc',
      position: 0,
      projectId: PROJECT_ID,
    }),
    listEpicComments: jest.fn().mockResolvedValue({ items: [] }),
    listEpicRelations: jest.fn().mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
    }),
    listEpicRelationCandidates: jest.fn().mockResolvedValue({
      items: [],
      total: 0,
      limit: 50,
      offset: 0,
    }),
    getWorkspaceEpicsByIdPrefix: jest.fn().mockResolvedValue([]),
    addEpicComment: jest.fn().mockResolvedValue({
      id: COMMENT_ID,
      epicId: EPIC_ID,
      content: 'Test',
      authorName: AGENT_NAME,
      createdAt: '2024-01-01T00:00:00Z',
    }),
    updateEpic: jest.fn().mockResolvedValue({
      id: EPIC_ID,
      projectId: PROJECT_ID,
      title: 'Updated',
      description: null,
      statusId: STATUS_ID,
      parentId: null,
      agentId: null,
      version: 2,
      tags: [],
      data: null,
      skillsRequired: null,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:01Z',
    }),
  } as never;
}

function makeEpicsServiceMock() {
  return {
    createEpicForProject: jest.fn().mockResolvedValue({
      id: EPIC_ID,
      projectId: PROJECT_ID,
      title: 'New Epic',
      description: null,
      statusId: STATUS_ID,
      parentId: null,
      agentId: null,
      version: 1,
      tags: [],
      data: null,
      skillsRequired: null,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    }),
    updateEpic: jest.fn().mockResolvedValue({
      id: EPIC_ID,
      projectId: PROJECT_ID,
      title: 'Updated',
      description: null,
      statusId: STATUS_ID,
      parentId: null,
      agentId: null,
      version: 2,
      tags: [],
      data: null,
      skillsRequired: null,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:01Z',
    }),
    addEpicComment: jest.fn().mockResolvedValue({
      id: COMMENT_ID,
      epicId: EPIC_ID,
      content: 'Test comment',
      authorName: AGENT_NAME,
      createdAt: '2024-01-01T00:00:00Z',
    }),
    updateEpicWithOutcome: jest.fn().mockResolvedValue({
      epic: {
        id: EPIC_ID,
        projectId: PROJECT_ID,
        title: 'Updated',
        description: null,
        statusId: STATUS_ID,
        parentId: null,
        agentId: null,
        version: 2,
        tags: [],
        data: null,
        skillsRequired: null,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:01Z',
      },
      outcome: { statusChanged: false, agentUnchanged: true, previousAssigneeAgent: null },
    }),
    deleteEpic: jest.fn().mockResolvedValue(undefined),
  } as never;
}

type EpicTestCtx = EpicToolContext & {
  epicRelationsService: NonNullable<EpicToolContext['epicRelationsService']>;
};

function makeEpicCtx(overrides: Partial<EpicToolContext> = {}): EpicTestCtx {
  return {
    storage: makeStorageMock(),
    epicsService: makeEpicsServiceMock(),
    epicRelationsService: {
      setRelation: jest.fn(),
      deleteRelation: jest.fn(),
    } as never,
    resolveSessionContext: jest.fn().mockResolvedValue({ success: true, data: makeAgentCtx() }),
    externalTaskResolver: { resolve: jest.fn() } as never,
    admitExternalTasks: jest.fn(() => true),
    ...overrides,
  };
}

describe('epic-tools handlers', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('handleListEpics', () => {
    it('returns description previews instead of descriptions by default', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listProjectEpics as jest.Mock).mockResolvedValue({
        items: [
          {
            id: EPIC_ID,
            title: 'Test Epic',
            description: 'a'.repeat(350),
            statusId: STATUS_ID,
            parentId: null,
            agentId: null,
            agentName: null,
            version: 1,
            tags: [],
          },
        ],
        total: 1,
        limit: 100,
        offset: 0,
      });

      const result = await handleListEpics(ctx, { sessionId: SESSION_ID });

      const item = dataOf<ListEpicsResponse>(result).epics[0];
      expect(item).not.toHaveProperty('description');
      expect(item.descriptionPreview).toBe(`${'a'.repeat(300)}…`);
      expect(item.descriptionLength).toBe(350);
    });

    it('returns full descriptions with includeDescription', async () => {
      const ctx = makeEpicCtx();
      const description = 'Full list description';
      (ctx.storage.listProjectEpics as jest.Mock).mockResolvedValue({
        items: [
          {
            id: EPIC_ID,
            title: 'Test Epic',
            description,
            statusId: STATUS_ID,
            parentId: null,
            agentId: null,
            agentName: null,
            version: 1,
            tags: [],
          },
        ],
        total: 1,
        limit: 100,
        offset: 0,
      });

      const result = await handleListEpics(ctx, {
        sessionId: SESSION_ID,
        includeDescription: true,
      });

      const item = dataOf<ListEpicsResponse>(result).epics[0];
      expect(item.description).toBe(description);
      expect(item).not.toHaveProperty('descriptionPreview');
      expect(item).not.toHaveProperty('descriptionLength');
    });
  });

  describe('handleListAssignedEpicsTasks', () => {
    it('keeps full descriptions on assigned task items', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listAssignedEpics as jest.Mock).mockResolvedValue({
        items: [
          {
            id: EPIC_ID,
            title: 'Assigned Epic',
            description: 'Full assigned-task description',
            statusId: STATUS_ID,
            parentId: null,
            agentId: AGENT_ID,
            agentName: AGENT_NAME,
            version: 1,
            tags: [],
          },
        ],
        total: 1,
        limit: 100,
        offset: 0,
      });

      const result = await handleListAssignedEpicsTasks(ctx, {
        sessionId: SESSION_ID,
        agentName: AGENT_NAME,
      });

      expect(result.success).toBe(true);
      expect(dataOf<ListAssignedEpicsTasksResponse>(result).epics[0].description).toBe(
        'Full assigned-task description',
      );
      expect(dataOf<ListAssignedEpicsTasksResponse>(result).epics[0]).not.toHaveProperty(
        'descriptionPreview',
      );
      expect(dataOf<ListAssignedEpicsTasksResponse>(result).epics[0]).not.toHaveProperty(
        'worktreePath',
      );
    });

    it('projects the linked path only on the matching assigned task', async () => {
      const ctx = makeEpicCtx();
      const fields = { title: 'Assigned', description: 'text', statusId: STATUS_ID, version: 1 };
      (ctx.storage.listAssignedEpics as jest.Mock).mockResolvedValue({
        items: [
          { ...fields, id: EPIC_ID },
          { ...fields, id: RELATED_ID },
        ],
        total: 2,
        limit: 100,
        offset: 0,
      });
      (ctx.storage.listWorktrees as jest.Mock).mockResolvedValue([
        { name: 'task', epicId: EPIC_ID, path: '/lane/task' },
        { name: 'unrelated', epicId: 'other', path: '/lane/other' },
      ]);
      const result = await handleListAssignedEpicsTasks(ctx, {
        sessionId: SESSION_ID,
        agentName: AGENT_NAME,
      });
      expect(result.success).toBe(true);
      const tasks = dataOf<ListAssignedEpicsTasksResponse>(result).epics;
      expect(tasks[0]).toMatchObject({ id: EPIC_ID, worktreePath: '/lane/task' });
      expect(tasks[1]).not.toHaveProperty('worktreePath');
      expect(ctx.storage.listWorktrees).toHaveBeenCalledWith(PROJECT_ID);
    });
  });

  describe('handleCreateEpic', () => {
    it('creates epic with title and status', async () => {
      const ctx = makeEpicCtx();
      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'New Epic',
        statusName: 'New',
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ id: EPIC_ID, version: 1 });
      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalled();
    });

    it('forwards parent and required skills with the creator context', async () => {
      const ctx = makeEpicCtx();

      await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Child Epic',
        parentId: '00000000-0000-0000-0000-000000000099',
        skillsRequired: ['source/testing'],
      });

      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          parentId: '00000000-0000-0000-0000-000000000099',
          skillsRequired: ['source/testing'],
        }),
        {
          actor: { type: 'agent', id: AGENT_ID },
          creatorAgentName: AGENT_NAME,
          sessionId: SESSION_ID,
        },
      );
    });

    it('forwards one focal-relative initial relation to the atomic service workflow', async () => {
      const ctx = makeEpicCtx();

      await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Atomic Epic',
        relation: { relatedEpicId: RELATED_ID.slice(0, 8), relation: 'blocked_by' },
      });

      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          relation: {
            relatedEpicId: RELATED_ID.slice(0, 8),
            relation: 'blocked_by',
          },
        }),
        {
          actor: { type: 'agent', id: AGENT_ID },
          creatorAgentName: AGENT_NAME,
          sessionId: SESSION_ID,
        },
      );
    });

    it('forwards a relations list to the atomic service workflow', async () => {
      const ctx = makeEpicCtx();

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Atomic Epic',
        relations: [
          { relatedEpicId: RELATED_ID, relation: 'related' },
          { relatedEpicId: '00000000-0000-0000-0000-000000000008', relation: 'blocks' },
        ],
      });

      expect(result.success).toBe(true);
      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          relations: [
            { relatedEpicId: RELATED_ID, relation: 'related' },
            { relatedEpicId: '00000000-0000-0000-0000-000000000008', relation: 'blocks' },
          ],
        }),
        {
          actor: { type: 'agent', id: AGENT_ID },
          creatorAgentName: AGENT_NAME,
          sessionId: SESSION_ID,
        },
      );
    });

    it('maps a route conflict between two relations without a deletion hint', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.createEpicForProject as jest.Mock).mockRejectedValue(
        new RelationRouteConflictError(1, 0, { sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID }),
      );

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Atomic Epic',
        relations: [
          { relatedEpicId: RELATED_ID, relation: 'related' },
          { relatedEpicId: '00000000-0000-0000-0000-000000000008', relation: 'related' },
        ],
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'RELATION_ROUTE_CONFLICT',
          message: expect.stringContaining('Relations 0 and 1'),
          data: {
            relationIndex: 1,
            conflictingRelationIndex: 0,
            currentEffect: { sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID },
          },
        },
      });
      expect(result.error?.message).not.toContain('Delete');
    });

    it('maps an indexed missing relation target with its relationIndex', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.createEpicForProject as jest.Mock).mockRejectedValue(
        new IndexedRelationError(1, new NotFoundError('Related Epic')),
      );

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Atomic Epic',
        relations: [
          { relatedEpicId: RELATED_ID, relation: 'related' },
          { relatedEpicId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', relation: 'related' },
        ],
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'RELATED_EPIC_NOT_FOUND',
          message: expect.any(String),
          data: { relationIndex: 1 },
        },
      });
    });

    it('maps an indexed ambiguous relation target with its relationIndex', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.createEpicForProject as jest.Mock).mockRejectedValue(
        new IndexedRelationError(
          0,
          new ValidationError('Multiple Epics match the related Epic address.', {
            code: 'AMBIGUOUS_RELATED_EPIC',
          }),
        ),
      );

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Atomic Epic',
        relations: [{ relatedEpicId: '00000000', relation: 'related' }],
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'AMBIGUOUS_RELATED_EPIC',
          message: expect.any(String),
          data: { code: 'AMBIGUOUS_RELATED_EPIC', relationIndex: 0 },
        },
      });
    });

    it('returns error when status not found', async () => {
      const ctx = makeEpicCtx();
      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'New Epic',
        statusName: 'Nonexistent',
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('STATUS_NOT_FOUND');
    });

    it.each([
      [new NotFoundError('Related Epic'), 'RELATED_EPIC_NOT_FOUND'],
      [
        new ValidationError('Multiple Epics match the related Epic address.', {
          code: 'AMBIGUOUS_RELATED_EPIC',
        }),
        'AMBIGUOUS_RELATED_EPIC',
      ],
      [new ForbiddenError('Guests cannot write Epic relations.'), 'AGENT_CONTEXT_REQUIRED'],
    ])(
      'maps atomic relation creation errors without exposing a partial Epic',
      async (error, code) => {
        const ctx = makeEpicCtx();
        (ctx.epicsService.createEpicForProject as jest.Mock).mockRejectedValue(error);

        const result = await handleCreateEpic(ctx, {
          sessionId: SESSION_ID,
          title: 'Atomic Epic',
          relation: { relatedEpicId: RELATED_ID, relation: 'related' },
        });

        expect(result.error?.code).toBe(code);
      },
    );
  });

  describe('handleGetEpicById', () => {
    it('returns epic with children and comments', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listSubEpics as jest.Mock).mockResolvedValue({ items: [], total: 0 });
      (ctx.storage.listEpicRelations as jest.Mock).mockResolvedValue({
        items: [],
        total: 51,
        limit: 50,
        offset: 0,
      });

      const result = await handleGetEpicById(ctx, { sessionId: SESSION_ID, id: EPIC_ID });
      expect(result.success).toBe(true);
      expect(dataOf<GetEpicByIdResponse>(result).epic.id).toBe(EPIC_ID);
      expect(dataOf<GetEpicByIdResponse>(result).epic.description).toBe('desc');
      expect(result.data).not.toHaveProperty('worktrees');
      expect(result.data).not.toHaveProperty('worktreeInstruction');
      expect(dataOf<GetEpicByIdResponse>(result).relations).toMatchObject({
        items: [],
        total: 51,
        limit: 50,
        offset: 0,
        truncated: true,
      });
      expect(ctx.storage.listEpicRelations).toHaveBeenCalledWith(EPIC_ID, {
        trackScope: 'main',
        excludeMcpHidden: true,
        limit: 50,
        offset: 0,
      });
    });

    it('returns error when epic not found', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getEpic as jest.Mock).mockRejectedValue(new NotFoundError('Epic', EPIC_ID));

      const result = await handleGetEpicById(ctx, { sessionId: SESSION_ID, id: EPIC_ID });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
    });

    it('returns all linked lane summaries and the worker instruction without unrelated lanes', async () => {
      const ctx = makeEpicCtx();
      const first = {
        name: 'one',
        path: '/lane/one',
        branch: 'devchain/one-123456',
        baseBranch: 'main',
      };
      const second = {
        name: 'two',
        path: '/lane/two',
        branch: 'devchain/two-123456',
        baseBranch: 'main',
      };
      (ctx.storage.listWorktrees as jest.Mock).mockResolvedValue([
        { ...first, epicId: EPIC_ID },
        { ...second, epicId: EPIC_ID },
        { name: 'other', epicId: RELATED_ID, path: '/lane/other' },
      ]);
      const result = await handleGetEpicById(ctx, { sessionId: SESSION_ID, id: EPIC_ID });
      expect(result.success).toBe(true);
      expect(dataOf<GetEpicByIdResponse>(result).worktrees).toEqual([
        { ...first, projectRootPath: '/tmp/test' },
        { ...second, projectRootPath: '/tmp/test' },
      ]);
      expect(dataOf<GetEpicByIdResponse>(result).worktreeInstruction).toBe(
        'This task has a worktree. Work in it by path: `cd <path> && …` for every command. It contains tracked files only; set it up from the project root.',
      );
      expect(ctx.storage.listWorktrees).toHaveBeenCalledWith(PROJECT_ID);
    });

    it.each([
      ['summary', false, true, AGENT_ID],
      ['description', true, true, null],
      ['root', false, false, AGENT_ID],
    ])('returns parent %s', async (_name, includeParentDescription, hasParent, agentId) => {
      const PARENT_ID = '00000000-0000-0000-0000-000000000098';
      const ctx = makeEpicCtx();
      if (hasParent) {
        const fields = {
          projectId: PROJECT_ID,
          statusId: STATUS_ID,
          agentId,
          version: 1,
          tags: [],
          data: null,
          skillsRequired: null,
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
        };
        (ctx.storage.getEpic as jest.Mock)
          .mockResolvedValueOnce({
            ...fields,
            id: EPIC_ID,
            title: 'Child Epic',
            description: 'child text',
            parentId: PARENT_ID,
          })
          .mockResolvedValueOnce({
            ...fields,
            id: PARENT_ID,
            title: 'Parent Epic',
            description: 'Large phase context',
            parentId: null,
            version: 3,
          });
      }
      const result = await handleGetEpicById(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        ...(includeParentDescription ? { includeParentDescription: true } : {}),
      });
      expect(result.success).toBe(true);
      if (hasParent)
        expect(dataOf<GetEpicByIdResponse>(result).parent).toEqual({
          id: PARENT_ID,
          title: 'Parent Epic',
          status: 'New',
          agentName: agentId ? AGENT_NAME : null,
          ...(includeParentDescription ? { description: 'Large phase context' } : {}),
        });
      else expect(result.data).not.toHaveProperty('parent');
    });
  });

  describe('Epic relation resources', () => {
    const relationRow = {
      relationId: 'relation-1',
      epicId: RELATED_ID,
      projectId: PROJECT_ID,
      projectName: 'Test Project',
      title: 'Related Epic',
      statusId: STATUS_ID,
      statusLabel: 'New',
      statusColor: '#ccc',
      statusMcpHidden: false,
      type: 'blocked_by',
      sourceEpicId: null,
      targetEpicId: null,
      createdAt: '2026-08-29T00:00:00.000Z',
      updatedAt: '2026-08-29T00:00:00.000Z',
    } as const;
    const candidate = {
      id: RELATED_ID,
      projectId: PROJECT_ID,
      projectName: 'Test Project',
      title: 'Related Epic',
      statusId: STATUS_ID,
      statusLabel: 'New',
      statusColor: '#ccc',
      statusMcpHidden: false,
      parentId: null,
    };

    it('lists bounded focal-relative rows with MCP-hidden filtering', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listEpicRelations as jest.Mock).mockResolvedValue({
        items: [relationRow],
        total: 3,
        limit: 1,
        offset: 1,
      });

      const result = await handleListEpicRelations(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        limit: 1,
        offset: 1,
      });

      expect(result).toMatchObject({
        success: true,
        data: {
          total: 3,
          limit: 1,
          offset: 1,
          items: [
            {
              relationId: 'relation-1',
              relation: 'blocked_by',
              sourceEpicId: null,
              targetEpicId: null,
              relatedEpic: { id: RELATED_ID, shortId: RELATED_ID.slice(0, 8) },
            },
          ],
        },
      });
      expect(ctx.storage.listEpicRelations).toHaveBeenCalledWith(EPIC_ID, {
        trackScope: 'main',
        excludeMcpHidden: true,
        limit: 1,
        offset: 1,
      });
    });

    it('reports the stored semantic source and target on list reads', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listEpicRelations as jest.Mock).mockResolvedValue({
        items: [{ ...relationRow, sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID }],
        total: 1,
        limit: 50,
        offset: 0,
      });

      const result = await handleListEpicRelations(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
      });

      expect(result).toMatchObject({
        success: true,
        data: { items: [{ sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID }] },
      });
    });

    it('lists workspace candidates with MCP-hidden filtering and paging', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.listEpicRelationCandidates as jest.Mock).mockResolvedValue({
        items: [candidate],
        total: 1,
        limit: 10,
        offset: 0,
      });

      const result = await handleListEpicRelationCandidates(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        q: 'related',
        limit: 10,
        offset: 0,
      });

      expect(result).toMatchObject({
        success: true,
        data: { items: [{ id: RELATED_ID, shortId: RELATED_ID.slice(0, 8) }], total: 1 },
      });
      expect(ctx.storage.listEpicRelationCandidates).toHaveBeenCalledWith(EPIC_ID, {
        trackScope: 'main',
        q: 'related',
        excludeMcpHidden: true,
        limit: 10,
        offset: 0,
      });
    });

    it('resolves a visible workspace target and delegates an agent set to the relation service', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([candidate]);
      (ctx.epicRelationsService.setRelation as jest.Mock).mockResolvedValue({
        type: 'blocks',
        sourceEpicId: EPIC_ID,
        targetEpicId: RELATED_ID,
      });

      const result = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID.slice(0, 8),
        relation: 'blocks',
      });

      expect(result).toEqual({
        success: true,
        data: {
          epicId: EPIC_ID,
          relatedEpicId: RELATED_ID,
          relation: 'blocks',
          sourceEpicId: EPIC_ID,
          targetEpicId: RELATED_ID,
        },
      });
      expect(ctx.storage.getWorkspaceEpicsByIdPrefix).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID.slice(0, 8),
        { excludeMcpHidden: true, trackScope: 'main' },
      );
      expect(ctx.epicRelationsService.setRelation).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID,
        'blocks',
        { actor: { type: 'agent', id: AGENT_ID } },
      );
    });

    it('reports the derived source and target for a Related set', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([candidate]);
      (ctx.epicRelationsService.setRelation as jest.Mock).mockResolvedValue({
        type: 'related',
        sourceEpicId: EPIC_ID,
        targetEpicId: RELATED_ID,
      });

      const result = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID,
        relation: 'related',
      });

      expect(result).toEqual({
        success: true,
        data: {
          epicId: EPIC_ID,
          relatedEpicId: RELATED_ID,
          relation: 'related',
          sourceEpicId: EPIC_ID,
          targetEpicId: RELATED_ID,
        },
      });
      expect(ctx.epicRelationsService.setRelation).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID,
        'related',
        { actor: { type: 'agent', id: AGENT_ID } },
      );
    });

    it('links an exact full target ID even when its status is hidden from reads', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([
        { ...candidate, statusLabel: 'Draft', statusMcpHidden: true },
      ]);
      (ctx.epicRelationsService.setRelation as jest.Mock).mockResolvedValue({
        type: 'related',
        sourceEpicId: EPIC_ID,
        targetEpicId: RELATED_ID,
      });

      const result = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID,
        relation: 'related',
      });

      expect(result.success).toBe(true);
      // The caller already holds the full ID, so the lookup stays workspace-bounded
      // but drops the MCP-hidden filter; a prefix keeps it (see the delete tests).
      expect(ctx.storage.getWorkspaceEpicsByIdPrefix).toHaveBeenCalledWith(EPIC_ID, RELATED_ID, {
        trackScope: 'main',
        excludeMcpHidden: false,
      });
      expect(ctx.epicRelationsService.setRelation).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID,
        'related',
        { actor: { type: 'agent', id: AGENT_ID } },
      );
    });

    it('returns safe ambiguity without invoking a relation mutation', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([
        candidate,
        { ...candidate, id: '00000000-0000-0000-0000-000000000008' },
      ]);

      const result = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: '00000000',
        relation: 'related',
      });

      expect(result.error?.code).toBe('AMBIGUOUS_RELATED_EPIC');
      expect(ctx.epicRelationsService.setRelation).not.toHaveBeenCalled();
    });

    it('returns the current target on a displacing set and demands an explicit delete', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([candidate]);
      const currentEffect = { sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID };
      (ctx.epicRelationsService.setRelation as jest.Mock).mockRejectedValue(
        new RelationConfirmationRequiredError(currentEffect),
      );

      const result = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: '33333333',
        relation: 'related',
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'RELATION_CONFIRMATION_REQUIRED',
          message:
            'This change displaces an active relation time route. Delete the existing Related pair explicitly, then retry this command.',
          data: { currentEffect },
        },
      });
    });

    it('delegates delete and maps guest authorization and standalone service errors', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([candidate]);
      (ctx.epicRelationsService.deleteRelation as jest.Mock).mockResolvedValue(true);

      await expect(
        handleDeleteEpicRelation(ctx, {
          sessionId: SESSION_ID,
          epicId: EPIC_ID,
          relatedEpicId: RELATED_ID,
        }),
      ).resolves.toEqual({
        success: true,
        data: { epicId: EPIC_ID, relatedEpicId: RELATED_ID, deleted: true },
      });

      (ctx.epicRelationsService.deleteRelation as jest.Mock).mockRejectedValueOnce(
        new ForbiddenError('Guests cannot write Epic relations.'),
      );
      expect(
        (
          await handleDeleteEpicRelation(ctx, {
            sessionId: SESSION_ID,
            epicId: EPIC_ID,
            relatedEpicId: RELATED_ID,
          })
        ).error?.code,
      ).toBe('AGENT_CONTEXT_REQUIRED');

      (ctx.epicRelationsService.deleteRelation as jest.Mock).mockRejectedValueOnce(
        new ServiceUnavailableError('EpicRelationsService'),
      );
      expect(
        (
          await handleDeleteEpicRelation(ctx, {
            sessionId: SESSION_ID,
            epicId: EPIC_ID,
            relatedEpicId: RELATED_ID,
          })
        ).error?.code,
      ).toBe('SERVICE_UNAVAILABLE');
    });

    it('deletes an exact full target ID without any prefix lookup', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicRelationsService.deleteRelation as jest.Mock).mockResolvedValue(true);

      const result = await handleDeleteEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID,
      });

      expect(result).toEqual({
        success: true,
        data: { epicId: EPIC_ID, relatedEpicId: RELATED_ID, deleted: true },
      });
      // The exact path resolves no prefix and applies no MCP-hidden filter:
      // a target hidden from reads stays deletable by its server-issued ID.
      expect(ctx.storage.getWorkspaceEpicsByIdPrefix).not.toHaveBeenCalled();
      expect(ctx.epicRelationsService.deleteRelation).toHaveBeenCalledWith(
        EPIC_ID,
        RELATED_ID,
        expect.anything(),
      );
    });

    it('keeps prefix resolution visible-only and never discloses hidden targets', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([]);

      const result = await handleDeleteEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: '22222222',
      });

      expect(result.error?.code).toBe('RELATED_EPIC_NOT_FOUND');
      expect(ctx.storage.getWorkspaceEpicsByIdPrefix).toHaveBeenCalledWith(EPIC_ID, '22222222', {
        trackScope: 'main',
        excludeMcpHidden: true,
      });
      expect(ctx.epicRelationsService.deleteRelation).not.toHaveBeenCalled();
    });

    it('recovers a blocked replacement through exact deletion and retry', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockResolvedValue([candidate]);
      const hiddenTargetId = '44444444-4444-4444-4444-444444444444';
      const setRelation = ctx.epicRelationsService.setRelation as jest.Mock;
      const deleteRelation = ctx.epicRelationsService.deleteRelation as jest.Mock;
      setRelation.mockRejectedValueOnce(
        new RelationConfirmationRequiredError({
          sourceEpicId: EPIC_ID,
          targetEpicId: hiddenTargetId,
        }),
      );
      deleteRelation.mockResolvedValueOnce(true);
      setRelation.mockResolvedValueOnce({
        relationId: 'relation-recovered',
        type: 'related',
        sourceEpicId: EPIC_ID,
        targetEpicId: RELATED_ID,
      });

      // The replacement refusal names the exact hidden current target.
      const refused = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID,
        relation: 'related',
      });
      expect(refused).toMatchObject({
        success: false,
        error: { code: 'RELATION_CONFIRMATION_REQUIRED' },
      });

      // The agent deletes that exact pair — no prefix lookup, no disclosure.
      (ctx.storage.getWorkspaceEpicsByIdPrefix as jest.Mock).mockClear();
      const deleted = await handleDeleteEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: hiddenTargetId,
      });
      expect(deleted).toEqual({
        success: true,
        data: { epicId: EPIC_ID, relatedEpicId: hiddenTargetId, deleted: true },
      });
      expect(ctx.storage.getWorkspaceEpicsByIdPrefix).not.toHaveBeenCalled();

      // The replacement retry now succeeds.
      const retried = await handleSetEpicRelation(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        relatedEpicId: RELATED_ID,
        relation: 'related',
      });
      expect(retried).toMatchObject({
        success: true,
        data: { relation: 'related', sourceEpicId: EPIC_ID, targetEpicId: RELATED_ID },
      });
    });

    it('does not let a full focal UUID escape the session project boundary', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getEpic as jest.Mock).mockResolvedValueOnce({
        id: EPIC_ID,
        projectId: 'foreign-project',
      });

      const result = await handleListEpicRelations(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
      });

      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
      expect(ctx.storage.listEpicRelations).not.toHaveBeenCalled();
    });
  });

  describe('handleAddEpicComment', () => {
    it('adds comment to epic', async () => {
      const ctx = makeEpicCtx();
      const result = await handleAddEpicComment(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        content: 'Test comment',
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ id: COMMENT_ID });
      expect(ctx.epicsService.addEpicComment).toHaveBeenCalledWith(
        EPIC_ID,
        PROJECT_ID,
        'Test comment',
        AGENT_ID,
        'agent',
      );
    });

    it('returns error when epic not found', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.addEpicComment as jest.Mock).mockRejectedValue(
        new NotFoundError('Epic', EPIC_ID),
      );

      const result = await handleAddEpicComment(ctx, {
        sessionId: SESSION_ID,
        epicId: EPIC_ID,
        content: 'Test',
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
    });
  });

  describe('handleUpdateEpic', () => {
    it('passes computed tag mutations to the service without expanding the response', async () => {
      const ctx = makeEpicCtx();

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        addTags: ['tag2'],
        removeTags: ['tag1'],
      });

      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        { tags: ['tag2'] },
        1,
        { actor: { type: 'agent', id: AGENT_ID }, trackId: null, sessionId: SESSION_ID },
      );
      expect(result).toEqual({ success: true, data: { id: EPIC_ID, version: 2 } });
    });

    it('passes an explicit empty tag replacement to the service', async () => {
      const ctx = makeEpicCtx();

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        setTags: [],
      });

      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        { tags: [] },
        1,
        { actor: { type: 'agent', id: AGENT_ID }, trackId: null, sessionId: SESSION_ID },
      );
      expect(result).toEqual({ success: true, data: { id: EPIC_ID, version: 2 } });
    });

    it('maps OptimisticLockError by class to VERSION_CONFLICT with currentVersion', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
        new OptimisticLockError('Epic', EPIC_ID, {
          expectedVersion: 1,
          actualVersion: 7,
        }),
      );
      (ctx.storage.getEpic as jest.Mock)
        .mockResolvedValueOnce({
          id: EPIC_ID,
          projectId: PROJECT_ID,
          title: 'Test Epic',
          version: 1,
          tags: [],
        })
        .mockResolvedValueOnce({ id: EPIC_ID, projectId: PROJECT_ID, version: 7 });

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        title: 'Updated',
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'Epic version conflict. Expected version 1, but current version is 7.',
          data: { currentVersion: 7 },
        },
      });
    });

    it('returns error when epic not found', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getEpic as jest.Mock).mockRejectedValue(new NotFoundError('Epic', EPIC_ID));

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        title: 'Updated',
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
    });

    it('returns error when status not found for statusName', async () => {
      const ctx = makeEpicCtx();
      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        statusName: 'Nonexistent',
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('STATUS_NOT_FOUND');
    });

    it('maps ValidationError from service to HIERARCHY_CONFLICT', async () => {
      const PARENT_B_ID = '00000000-0000-0000-0000-000000000099';
      const ctx = makeEpicCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
        new ValidationError(
          'Cannot move an epic that has sub-epics under another parent (one-level hierarchy).',
          { epicId: EPIC_ID, parentId: PARENT_B_ID },
        ),
      );

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        parentId: PARENT_B_ID,
      });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('HIERARCHY_CONFLICT');
      expect(result.error?.message).toContain('Cannot move an epic that has sub-epics');
    });

    it('passes descriptionEdits and appendDescription through to the service', async () => {
      const ctx = makeEpicCtx();

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        descriptionEdits: [{ find: 'old line', replace: 'new line' }],
        appendDescription: 'follow-up',
      });

      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        {
          descriptionEdits: [{ find: 'old line', replace: 'new line' }],
          appendDescription: 'follow-up',
        },
        1,
        { actor: { type: 'agent', id: AGENT_ID }, trackId: null, sessionId: SESSION_ID },
      );
      expect(result.success).toBe(true);
    });

    it('maps DescriptionEditNotFoundError with its edit facts', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
        new DescriptionEditNotFoundError(0, 'vanished text', 0),
      );

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        descriptionEdits: [{ find: 'vanished text', replace: 'x' }],
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'DESCRIPTION_EDIT_NOT_FOUND',
          message: expect.any(String),
          data: { index: 0, find: 'vanished text', matchCount: 0 },
        },
      });
    });

    it('maps DescriptionEditAmbiguousError with its edit facts', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
        new DescriptionEditAmbiguousError(1, 'aa', 2),
      );

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        descriptionEdits: [
          { find: 'unique', replace: 'x' },
          { find: 'aa', replace: 'y' },
        ],
      });

      expect(result).toEqual({
        success: false,
        error: {
          code: 'DESCRIPTION_EDIT_AMBIGUOUS',
          message: expect.any(String),
          data: { index: 1, find: 'aa', matchCount: 2 },
        },
      });
    });

    it('surfaces edit contexts, the append junction, and the final length from the outcome', async () => {
      const ctx = makeEpicCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockResolvedValue({
        epic: {
          id: EPIC_ID,
          projectId: PROJECT_ID,
          title: 'Test Epic',
          description: 'final text',
          statusId: STATUS_ID,
          parentId: null,
          agentId: null,
          version: 2,
          tags: [],
          data: null,
          skillsRequired: null,
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:01Z',
        },
        outcome: {
          statusChanged: false,
          agentUnchanged: true,
          previousAssigneeAgent: null,
          descriptionEdit: {
            text: 'final text',
            descriptionEdits: [{ index: 0, context: '…final text…' }],
            appended: { context: 'before\n\nafter' },
            descriptionLength: 10,
          },
        },
      });

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        descriptionEdits: [{ find: 'draft', replace: 'final text' }],
        appendDescription: 'after',
      });

      expect(result).toEqual({
        success: true,
        data: {
          id: EPIC_ID,
          version: 2,
          descriptionEdits: [{ index: 0, context: '…final text…' }],
          appended: { context: 'before\n\nafter' },
          descriptionLength: 10,
        },
      });
    });
  });

  describe('handleDeleteEpic', () => {
    it('resolves short IDs and delegates delete to epicsService with actor context', async () => {
      const ctx = makeEpicCtx();
      resolveEpicIdMock.mockResolvedValueOnce({ success: true, data: { epicId: EPIC_ID } });

      const result = await handleDeleteEpic(ctx, { sessionId: SESSION_ID, id: 'abcd1234' });

      expect(result.success).toBe(true);
      expect(resolveEpicIdMock).toHaveBeenCalledWith(ctx.storage, PROJECT_ID, 'abcd1234', 'main');
      expect(ctx.epicsService.deleteEpic).toHaveBeenCalledWith(EPIC_ID, {
        actor: { type: 'agent', id: AGENT_ID },
        trackId: null,
        sessionId: SESSION_ID,
      });
      expect(result.data).toEqual({ id: EPIC_ID, deleted: true });
    });

    it('returns resolver failure when prefix resolution fails', async () => {
      const ctx = makeEpicCtx();
      resolveEpicIdMock.mockResolvedValueOnce({
        success: false,
        error: {
          code: 'EPIC_NOT_FOUND',
          message: 'No epic matched prefix abcd1234',
        },
      });

      const result = await handleDeleteEpic(ctx, { sessionId: SESSION_ID, id: 'abcd1234' });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
      expect(ctx.storage.getEpic).not.toHaveBeenCalled();
      expect(ctx.epicsService.deleteEpic).not.toHaveBeenCalled();
    });

    it('returns EPIC_NOT_FOUND when epic lookup fails', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getEpic as jest.Mock).mockRejectedValue(new NotFoundError('Epic', EPIC_ID));

      const result = await handleDeleteEpic(ctx, { sessionId: SESSION_ID, id: EPIC_ID });

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
      expect(ctx.epicsService.deleteEpic).not.toHaveBeenCalled();
    });

    it('returns EPIC_NOT_FOUND when resolved epic belongs to another project', async () => {
      const ctx = makeEpicCtx();
      (ctx.storage.getEpic as jest.Mock).mockResolvedValue({
        id: EPIC_ID,
        title: 'Wrong project epic',
        projectId: '00000000-0000-0000-0000-000000000099',
        description: null,
        statusId: STATUS_ID,
        parentId: null,
        agentId: null,
        version: 1,
        tags: [],
        data: null,
        skillsRequired: null,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      });

      const result = await handleDeleteEpic(ctx, { sessionId: SESSION_ID, id: EPIC_ID });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('EPIC_NOT_FOUND');
    });
  });
});

describe('epic-tools external task links', () => {
  const LINK_ID = '00000000-0000-0000-0000-0000000000aa';
  const linkPayload = {
    connectionId: 'connection-jira',
    connectionGeneration: 4,
    provider: 'jira' as const,
    remoteScopeKey: 'acme.atlassian.net',
    remoteTaskId: 'ENG-1',
    sourceSnapshot: {
      remoteKey: 'ENG-1',
      title: 'Remote title',
      description: 'Remote body',
      webUrl: 'https://acme.atlassian.net/browse/ENG-1',
      workAreaId: 'project-eng',
      workAreaName: 'Engineering',
      statusName: 'In Progress',
    },
  };
  const storedLink = {
    id: LINK_ID,
    epicId: EPIC_ID,
    projectId: PROJECT_ID,
    connectionId: 'connection-jira',
    provider: 'jira' as const,
    remoteScopeKey: 'acme.atlassian.net',
    remoteTaskId: 'ENG-1',
    sourceSnapshot: linkPayload.sourceSnapshot,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  };

  function linkCtx(overrides: Partial<EpicToolContext> = {}) {
    const resolve = jest.fn().mockResolvedValue({
      provider: 'jira',
      detail: { title: 'Remote title', description: 'Remote body' },
      link: linkPayload,
      linkedEpicId: null,
    });
    const ctx = makeEpicCtx({ externalTaskResolver: { resolve } as never, ...overrides });
    return { ctx, resolve };
  }

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('handleCreateEpic', () => {
    it('defaults title and description to the remote task and writes the link with the epic', async () => {
      const { ctx, resolve } = linkCtx();

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        externalTask: { ref: 'https://acme.atlassian.net/browse/ENG-1' },
      });

      expect(result.success).toBe(true);
      expect(resolve).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        ref: 'https://acme.atlassian.net/browse/ENG-1',
        provider: undefined,
      });
      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          title: 'Remote title',
          description: 'Remote body',
          parentId: null,
          externalTaskLink: linkPayload,
        }),
        expect.anything(),
      );
      // The link was written atomically with the epic; no second read after commit.
      expect(result.data).toEqual({ id: EPIC_ID, version: 1 });
      expect(ctx.storage.listExternalTaskLinksForEpic).not.toHaveBeenCalled();
    });

    it('keeps an explicit title and description', async () => {
      const { ctx } = linkCtx();

      await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Own title',
        description: 'Own body',
        externalTask: { ref: 'ENG-1', provider: 'jira' },
      });

      expect(ctx.epicsService.createEpicForProject).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ title: 'Own title', description: 'Own body' }),
        expect.anything(),
      );
    });

    it('refuses a link on a new sub-epic before any vendor read and creates nothing', async () => {
      const { ctx, resolve } = linkCtx();

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        title: 'Child',
        parentId: RELATED_ID,
        externalTask: { ref: 'ENG-1' },
      });

      expect(result.error?.code).toBe('EXTERNAL_TASK_LINK_TOP_LEVEL_ONLY');
      expect(resolve).not.toHaveBeenCalled();
      expect(ctx.epicsService.createEpicForProject).not.toHaveBeenCalled();
    });

    it('returns EXTERNAL_TASK_ALREADY_LINKED with the linked epic id', async () => {
      const { ctx } = linkCtx();
      (ctx.epicsService.createEpicForProject as jest.Mock).mockRejectedValue(
        new AppError('Already linked.', 'EXTERNAL_TASK_ALREADY_LINKED', 409, {
          epicId: RELATED_ID,
          linkId: LINK_ID,
        }),
      );

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        externalTask: { ref: 'ENG-1' },
      });

      expect(result.error).toMatchObject({
        code: 'EXTERNAL_TASK_ALREADY_LINKED',
        data: { epicId: RELATED_ID },
      });
    });

    it.each([
      [
        new AppError('Pick one.', 'PROVIDER_REQUIRED', 400, {
          connectedProviders: ['clickup', 'jira'],
        }),
        { code: 'PROVIDER_REQUIRED', data: { connectedProviders: ['clickup', 'jira'] } },
      ],
      [new JiraProviderError('not_found'), { code: 'EXTERNAL_TASK_NOT_FOUND' }],
    ])('maps a resolver refusal %# without creating the epic', async (error, expected) => {
      const { ctx, resolve } = linkCtx();
      resolve.mockRejectedValue(error);

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        externalTask: { ref: 'ENG-1' },
      });

      expect(result.error).toMatchObject(expected);
      expect(ctx.epicsService.createEpicForProject).not.toHaveBeenCalled();
    });

    it('refuses a guest with AGENT_CONTEXT_REQUIRED before any vendor read', async () => {
      const { ctx, resolve } = linkCtx({
        resolveSessionContext: jest.fn().mockResolvedValue({
          success: true,
          data: {
            type: 'guest',
            guest: { id: 'guest-1', name: 'Guest' },
            project: { id: PROJECT_ID, name: 'Test Project', rootPath: '/tmp/test' },
          },
        }),
      });

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        externalTask: { ref: 'ENG-1' },
      });

      expect(result.error?.code).toBe('AGENT_CONTEXT_REQUIRED');
      expect(resolve).not.toHaveBeenCalled();
    });

    it('refuses with INTEGRATIONS_UNAVAILABLE when the instance may not call vendors', async () => {
      const { ctx, resolve } = linkCtx({ admitExternalTasks: () => false });

      const result = await handleCreateEpic(ctx, {
        sessionId: SESSION_ID,
        externalTask: { ref: 'ENG-1' },
      });

      expect(result.error?.code).toBe('INTEGRATIONS_UNAVAILABLE');
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  describe('handleUpdateEpic', () => {
    it('sets the link together with other edits under the version check', async () => {
      const { ctx } = linkCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockResolvedValueOnce({
        epic: { id: EPIC_ID, version: 3 },
        outcome: {
          statusChanged: false,
          agentUnchanged: true,
          previousAssigneeAgent: null,
          externalTask: { change: 'set', link: storedLink, releasedManagedLinkIds: ['managed-1'] },
        },
      });

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 2,
        title: 'Renamed',
        externalTask: { ref: 'ENG-1' },
      });

      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        { title: 'Renamed', externalTask: { set: linkPayload } },
        2,
        expect.anything(),
      );
      expect(result.data).toEqual({
        id: EPIC_ID,
        version: 3,
        externalTask: {
          change: 'set',
          linkId: LINK_ID,
          provider: 'jira',
          remoteKey: 'ENG-1',
          releasedManagedLinkIds: ['managed-1'],
        },
      });
    });

    /** Makes the stored epic a sub-epic. The parent lookup of an update reads the same mock. */
    async function storeAsSubEpic(ctx: EpicToolContext) {
      const epic = await ctx.storage.getEpic(EPIC_ID);
      (ctx.storage.getEpic as jest.Mock).mockResolvedValue({ ...epic, parentId: RELATED_ID });
    }

    it.each([
      ['an epic that has a parent', true, {}],
      ['an update that sets a parent', false, { parentId: RELATED_ID }],
    ])('refuses a link on %s before any vendor read', async (_case, subEpic, edit) => {
      const { ctx, resolve } = linkCtx();
      if (subEpic) await storeAsSubEpic(ctx);

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 2,
        externalTask: { ref: 'ENG-1' },
        ...edit,
      });

      expect(result.error?.code).toBe('EXTERNAL_TASK_LINK_TOP_LEVEL_ONLY');
      expect(resolve).not.toHaveBeenCalled();
      expect(ctx.epicsService.updateEpicWithOutcome).not.toHaveBeenCalled();
    });

    it.each([
      ['a clear', { externalTask: { clear: true as const } }, { externalTask: { clear: true } }],
      [
        'a link in an update that removes the parent',
        { externalTask: { ref: 'ENG-1' }, clearParent: true },
        { parentId: null, externalTask: { set: linkPayload } },
      ],
    ])('allows %s on a sub-epic', async (_case, edit, expected) => {
      const { ctx } = linkCtx();
      await storeAsSubEpic(ctx);

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 2,
        ...edit,
      });

      expect(result.success).toBe(true);
      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        expected,
        2,
        expect.anything(),
      );
    });

    it('refuses a guest clear with AGENT_CONTEXT_REQUIRED before any write', async () => {
      const { ctx, resolve } = linkCtx({
        resolveSessionContext: jest.fn().mockResolvedValue({
          success: true,
          data: {
            type: 'guest',
            guest: { id: 'guest-1', name: 'Guest' },
            project: { id: PROJECT_ID, name: 'Test Project', rootPath: '/tmp/test' },
          },
        }),
      });

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 2,
        title: 'Renamed',
        externalTask: { clear: true },
      });

      expect(result.error?.code).toBe('AGENT_CONTEXT_REQUIRED');
      expect(resolve).not.toHaveBeenCalled();
      for (const write of Object.values(ctx.epicsService as unknown as Record<string, jest.Mock>)) {
        expect(write).not.toHaveBeenCalled();
      }
    });

    it('clears the link without a vendor read', async () => {
      const { ctx, resolve } = linkCtx();

      await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 2,
        externalTask: { clear: true },
      });

      expect(resolve).not.toHaveBeenCalled();
      expect(ctx.epicsService.updateEpicWithOutcome).toHaveBeenCalledWith(
        EPIC_ID,
        { externalTask: { clear: true } },
        2,
        expect.anything(),
      );
    });

    it('returns VERSION_CONFLICT for a stale clear', async () => {
      const { ctx } = linkCtx();
      (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
        new OptimisticLockError('Epic', EPIC_ID),
      );

      const result = await handleUpdateEpic(ctx, {
        sessionId: SESSION_ID,
        id: EPIC_ID,
        version: 1,
        externalTask: { clear: true },
      });

      expect(result.error?.code).toBe('VERSION_CONFLICT');
    });

    it.each(['EPIC_ALREADY_LINKED', 'EPIC_NOT_LINKED', 'INTEGRATION_CONNECTION_CHANGED'])(
      'passes the %s refusal through with its data',
      async (code) => {
        const { ctx } = linkCtx();
        (ctx.epicsService.updateEpicWithOutcome as jest.Mock).mockRejectedValue(
          new AppError('Refused.', code, 409, { epicId: EPIC_ID }),
        );

        const result = await handleUpdateEpic(ctx, {
          sessionId: SESSION_ID,
          id: EPIC_ID,
          version: 2,
          externalTask: { ref: 'ENG-1' },
        });

        expect(result.error).toMatchObject({ code, data: { epicId: EPIC_ID } });
      },
    );
  });

  describe('handleGetEpicById', () => {
    it('lists linked remote tasks from local rows', async () => {
      const { ctx, resolve } = linkCtx();
      (ctx.storage.listExternalTaskLinksForEpic as jest.Mock).mockResolvedValue([
        storedLink,
        {
          ...storedLink,
          id: 'managed-link',
          remoteTaskId: 'ENG-9',
          sourceSnapshot: { managedProjectionId: 'projection-1', remoteKey: 'ENG-9' },
        },
      ]);

      const result = await handleGetEpicById(ctx, { sessionId: SESSION_ID, id: EPIC_ID });

      expect(dataOf<GetEpicByIdResponse>(result).externalLinks).toEqual([
        {
          linkId: LINK_ID,
          provider: 'jira',
          remoteKey: 'ENG-1',
          title: 'Remote title',
          webUrl: 'https://acme.atlassian.net/browse/ENG-1',
          managed: false,
        },
        {
          linkId: 'managed-link',
          provider: 'jira',
          remoteKey: 'ENG-9',
          title: null,
          webUrl: null,
          managed: true,
        },
      ]);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('omits externalLinks when the epic has none', async () => {
      const { ctx } = linkCtx();

      const result = await handleGetEpicById(ctx, { sessionId: SESSION_ID, id: EPIC_ID });

      expect(result.data).not.toHaveProperty('externalLinks');
    });
  });
});
