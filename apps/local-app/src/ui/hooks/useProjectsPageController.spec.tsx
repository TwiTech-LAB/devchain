import { SessionApiError } from '@/ui/lib/http-json';
import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type {
  CreateFromTemplateResponse,
  ProjectsQueryData,
  ProjectWithStats,
  ProjectWorkspace,
  SetupPreviewResponse,
} from '@/ui/pages/projects/lib/project-contracts';
import { HOME_BACKEND } from '@/ui/lib/api-transport';
import { projectsQueryKeys } from '@/ui/pages/projects/lib/project-query-keys';
import { InMemoryProjectsPageApi } from '../../../test/helpers/in-memory-projects-page-api';
import { useProjectsPageController } from './useProjectsPageController';
import { RuntimeProvider, runtimeInfoQueryKey } from './useRuntime';

const mockToast = jest.fn();
const mockNavigate = jest.fn();
const mockSetSelectedProjectId = jest.fn();
const mockActivateProject = jest.fn();
let mockSelectedProjectId: string | undefined;
let mockBindings = new Map<string, { projectId: string; remoteId: string; state: string }>();
let mockBindingsLoaded = true;
const mockRemotes = [{ id: 'remote-1', name: 'vm-1' }];
jest.mock('@/ui/hooks/useRemotes', () => ({
  useRemotes: () => ({
    bindingByProjectId: mockBindings,
    bindingsLoaded: mockBindingsLoaded,
    remotes: mockRemotes,
  }),
}));

jest.mock('@/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }));
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    selectedProjectId: mockSelectedProjectId,
    setSelectedProjectId: mockSetSelectedProjectId,
    activateProject: mockActivateProject,
  }),
}));
jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

const project = (id: string, rootPath = `/work/${id}`): ProjectWithStats => ({
  id,
  workspaceId: 'default',
  name: `Project ${id}`,
  description: null,
  rootPath,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
});

const outdatedProject = (target = '2.0.0', slug = 'starter'): ProjectWithStats => ({
  ...project('one'),
  bundledUpgradeAvailable: target,
  templateMetadata: { slug, source: 'bundled', version: '1.0.0' },
});

const template = {
  slug: 'starter',
  name: 'Starter',
  source: 'bundled' as const,
  versions: null,
  latestVersion: null,
};
const registryTemplate = {
  ...template,
  source: 'registry' as const,
  versions: ['2.0.0', '1.0.0'],
  latestVersion: '2.0.0',
};

const workspace = (
  id: string,
  position: number,
  options: Partial<ProjectWorkspace> = {},
): ProjectWorkspace => ({
  id,
  name: id === 'default' ? 'Default' : id,
  isDefault: id === 'default',
  position,
  projectCount: 0,
  deviceGrantCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...options,
});

function emptyPreview(): SetupPreviewResponse {
  return {
    payload: {
      version: 1,
      prompts: [],
      profiles: [],
      agents: [],
      statuses: [],
      watchers: [],
      subscribers: [],
      teams: [],
      providerModels: [],
      providerEfforts: [],
      presets: [],
      scheduledEpics: [],
    },
    providerSummary: [],
    familyAlternatives: [],
    presetProviderCoverage: [],
    localAvailability: { installedProviders: [] },
  };
}

function configuredPreview(): SetupPreviewResponse {
  return {
    payload: {
      version: 1,
      prompts: [],
      profiles: [
        {
          id: 'profile-1',
          name: 'Coder Profile',
          provider: { name: 'codex' },
          providerConfigs: [{ name: 'main', providerName: 'codex' }],
        },
      ],
      agents: [
        {
          name: 'Coder',
          profileId: 'profile-1',
          isProjectOwner: false,
          providerConfigName: 'main',
        },
      ],
      statuses: [],
      watchers: [],
      subscribers: [],
      teams: [
        {
          name: 'Core',
          memberAgentNames: ['Coder'],
          allowTeamLeadCreateAgents: true,
          profileNames: ['Coder Profile'],
        },
      ],
      providerModels: [],
      providerEfforts: [],
      presets: [
        {
          name: 'balanced',
          agentConfigs: [{ agentName: 'Coder', providerConfigName: 'main' }],
        },
      ],
      scheduledEpics: [],
    },
    providerSummary: [{ name: 'codex', available: true, families: ['reasoning'], agentCount: 1 }],
    familyAlternatives: [
      {
        familySlug: 'reasoning',
        defaultProvider: 'codex',
        defaultProviderAvailable: true,
        availableProviders: ['codex'],
        hasAlternatives: true,
      },
    ],
    presetProviderCoverage: [
      {
        presetName: 'balanced',
        referencedProviders: ['codex'],
        coversAllAgents: true,
        coveredAgentNames: ['Coder'],
        agentResolvedProviders: { Coder: 'codex' },
      },
    ],
    localAvailability: { installedProviders: [{ id: 'codex', name: 'codex' }] },
  };
}

function renderController(api: InMemoryProjectsPageApi, options: { initialEntry?: string } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(runtimeInfoQueryKey, { bootId: 'test-boot', version: '1' });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <MemoryRouter initialEntries={[options.initialEntry ?? '/projects']}>
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider>{children}</RuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { ...renderHook(() => useProjectsPageController(api), { wrapper }), queryClient };
}

async function readyRows(result: ReturnType<typeof renderController>['result']) {
  await waitFor(() => expect(result.current.table.content.kind).toBe('ready'));
  if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
  return result.current.table.content.groups.flatMap((group) => group.rows);
}

function noticeProjectIds(result: ReturnType<typeof renderController>['result']) {
  return result.current.table.notice?.items.map((item) => item.projectId);
}

async function advanceWizard(
  getController: () => { goNext: () => void; currentIndex: number },
  steps: number,
) {
  for (let index = 1; index < steps; index += 1) {
    act(() => getController().goNext());
    await waitFor(() => expect(getController().currentIndex).toBe(index));
  }
}

async function submitCreate(result: ReturnType<typeof renderController>['result']) {
  act(() => result.current.table.openCreate());
  await waitFor(() =>
    expect(result.current.dialogs.create.source.values.templateId).toBe('starter'),
  );
  act(() => {
    result.current.dialogs.create.source.changeName('Created');
    result.current.dialogs.create.source.changeRootPath('/work/created');
  });
  act(() => result.current.dialogs.create.source.submit());
  await waitFor(() => expect(result.current.dialogs.create.wizard.isLoading).toBe(false));
  expect(result.current.dialogs.create.wizard.open).toBe(true);
  await advanceWizard(
    () => result.current.dialogs.create.wizard.controller,
    result.current.dialogs.create.wizard.controller.totalSteps,
  );
  act(() => result.current.dialogs.create.wizard.controller.submit());
}

describe('useProjectsPageController semantic presentation', () => {
  beforeEach(() => {
    mockBindings = new Map();
    mockBindingsLoaded = true;
    mockSelectedProjectId = undefined;
    mockToast.mockReset();
    mockNavigate.mockReset();
    mockSetSelectedProjectId.mockReset();
    mockActivateProject.mockReset();
  });

  it('returns only table and dialogs and opens a project selection before navigation', async () => {
    const api = new InMemoryProjectsPageApi({ projects: { items: [project('one')] } });
    const { result } = renderController(api);
    const [row] = await readyRows(result);

    act(() => row.open());

    expect(Object.keys(result.current)).toEqual(['table', 'dialogs']);
    expect(mockActivateProject).toHaveBeenCalledWith(project('one'));
    expect(mockNavigate).toHaveBeenCalledWith('/board');
    expect(mockActivateProject.mock.invocationCallOrder[0]).toBeLessThan(
      mockNavigate.mock.invocationCallOrder[0],
    );
  });

  it.each(['remote'])('locks rows in binding state %s from useRemotes', async (state) => {
    mockBindings.set('two', { projectId: 'two', remoteId: 'remote-1', state });
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one'), project('two')] },
      remoteOwners: [
        { projectId: 'two', remoteId: 'remote-1', remoteName: 'vm-1', state: 'remote' },
      ],
    });
    const { result } = renderController(api);

    await waitFor(async () => {
      const rows = await readyRows(result);
      expect(rows.find((row) => row.id === 'two')?.remoteLock).not.toBeNull();
    });
    const rows = await readyRows(result);
    expect(rows.find((row) => row.id === 'one')?.remoteLock).toBeNull();
  });

  it('optimistically updates, then closes and reports success', async () => {
    let resolveUpdate!: (value: {
      project: ProjectWithStats;
      provisioningWarnings: never[];
    }) => void;
    const pendingUpdate = new Promise<{
      project: ProjectWithStats;
      provisioningWarnings: never[];
    }>((resolve) => {
      resolveUpdate = resolve;
    });
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      overrides: { updateProject: () => pendingUpdate },
    });
    const { result, queryClient } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.edit());
    act(() => result.current.dialogs.edit.changeName('Renamed'));
    act(() => result.current.dialogs.edit.submit());

    await waitFor(() =>
      expect(
        queryClient.getQueryData<{ items: ProjectWithStats[] }>(projectsQueryKeys.list())?.items[0]
          .name,
      ).toBe('Renamed'),
    );
    await act(async () => {
      resolveUpdate({ project: { ...project('one'), name: 'Renamed' }, provisioningWarnings: [] });
      await pendingUpdate;
    });
    await waitFor(() => expect(result.current.dialogs.edit.open).toBe(false));
    expect(api.calls.updateProject[0]).toEqual([
      'one',
      expect.objectContaining({ name: 'Renamed' }),
    ]);
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Success',
      description: 'Project updated successfully',
    });
  });

  it('rolls an update back and keeps the editor open on error', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      overrides: { updateProject: new Error('Update unavailable') },
    });
    const { result, queryClient } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.edit());
    act(() => result.current.dialogs.edit.changeName('Renamed'));
    act(() => result.current.dialogs.edit.submit());

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: 'Error',
        description: 'Update unavailable',
        variant: 'destructive',
      }),
    );
    expect(result.current.dialogs.edit.open).toBe(true);
    expect(
      queryClient.getQueryData<{ items: ProjectWithStats[] }>(projectsQueryKeys.list())?.items[0]
        .name,
    ).toBe('Project one');
  });

  it('preserves selection when deleting an unselected project', async () => {
    mockSelectedProjectId = 'one';
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one'), project('two')] },
    });
    const { result } = renderController(api);
    const rows = await readyRows(result);
    act(() => rows[1].requestDelete());
    act(() => result.current.dialogs.delete.confirm());

    await waitFor(() => expect(result.current.dialogs.delete.open).toBe(false));
    expect(mockSetSelectedProjectId).not.toHaveBeenCalled();
    expect(api.calls.listProjects.length).toBeGreaterThan(1);
  });

  it('selects a replacement before refetch when deleting the selected project', async () => {
    mockSelectedProjectId = 'one';
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one'), project('two')] },
    });
    const { result } = renderController(api);
    const rows = await readyRows(result);
    let listCallsAtSelection = 0;
    mockSetSelectedProjectId.mockImplementation(() => {
      listCallsAtSelection = api.calls.listProjects.length;
    });
    act(() => rows[0].requestDelete());
    act(() => result.current.dialogs.delete.confirm());

    await waitFor(() => expect(result.current.dialogs.delete.open).toBe(false));
    expect(mockSetSelectedProjectId).toHaveBeenCalledWith('two');
    expect(listCallsAtSelection).toBe(1);
    expect(api.calls.listProjects.length).toBeGreaterThan(1);
  });

  it('toggles the active sort and resets a newly selected field to ascending', async () => {
    const api = new InMemoryProjectsPageApi({ projects: { items: [project('one')] } });
    const { result } = renderController(api);
    await readyRows(result);
    act(() => result.current.table.toggleSort('name'));
    expect(result.current.table.sortOrder).toBe('desc');
    act(() => result.current.table.toggleSort('rootPath'));
    expect(result.current.table.sortField).toBe('rootPath');
    expect(result.current.table.sortOrder).toBe('asc');
  });

  it('temporarily derives disclosure state from search and restores saved collapses when cleared', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: {
        items: [project('one'), { ...project('two'), workspaceId: 'labs' }],
      },
      workspaces: [
        workspace('default', 0, { projectCount: 1 }),
        workspace('labs', 1, { name: 'Labs', projectCount: 1 }),
      ],
    });
    const { result } = renderController(api);
    await readyRows(result);
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups.every((group) => group.isExpanded)).toBe(true);

    act(
      () =>
        result.current.table.content.kind === 'ready' &&
        result.current.table.content.groups[0]?.toggleExpanded(),
    );
    expect(result.current.table.content.kind).toBe('ready');
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups[0]?.isExpanded).toBe(false);

    act(() => result.current.table.changeSearch('Project one'));
    expect(result.current.table.content.kind).toBe('ready');
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups.map((group) => group.isExpanded)).toEqual([
      true,
      false,
    ]);

    act(() => result.current.table.changeSearch(''));
    expect(result.current.table.content.kind).toBe('ready');
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups.map((group) => group.isExpanded)).toEqual([
      false,
      true,
    ]);
  });

  it('reveals workspace controls after creating a second workspace without moving projects', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      workspaces: [workspace('default', 0, { projectCount: 1 })],
      pairedDevices: [
        { kid: 'kid-1', label: 'Pixel' },
        { kid: 'kid-0', label: 'Pixel', olderEntry: true },
      ],
    });
    const { result } = renderController(api);
    await readyRows(result);
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups.map((group) => group.name)).toEqual(['Default']);

    act(() => result.current.table.openCreateWorkspace());
    await waitFor(() =>
      expect(result.current.dialogs.workspaces.create.secondWorkspaceImpact).toEqual(
        expect.objectContaining({
          isLoading: false,
          devices: [{ kid: 'kid-1', label: 'Pixel' }],
        }),
      ),
    );
    act(() => result.current.dialogs.workspaces.create.changeName('Labs'));
    act(() => result.current.dialogs.workspaces.create.submit());

    await waitFor(() => {
      expect(result.current.table.content.kind).toBe('ready');
      if (result.current.table.content.kind !== 'ready') return;
      expect(result.current.table.content.groups.map((item) => item.name)).toEqual([
        'Default',
        'Labs',
      ]);
    });
    expect(api.calls.listPairedDevices).toHaveLength(1);
    await expect(api.listProjects()).resolves.toEqual(
      expect.objectContaining({
        items: [expect.objectContaining({ id: 'one', workspaceId: 'default' })],
      }),
    );
  });

  it('keeps workspace assignment in create intents and out of Edit Project PUT bodies', async () => {
    const labs = workspace('labs', 1, { name: 'Labs' });
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      workspaces: [workspace('default', 0, { projectCount: 1 }), labs],
      templates: [template],
      setupPreview: emptyPreview(),
      createResult: {
        success: true,
        project: { id: 'created', name: 'Created', workspaceId: 'default' },
      },
    });
    const { result } = renderController(api);
    const [row] = await readyRows(result);

    await submitCreate(result);
    await waitFor(() => expect(api.calls.createFromTemplate).toHaveLength(1));
    expect(api.calls.createFromTemplate[0][0]).toEqual(
      expect.objectContaining({ workspaceId: 'default' }),
    );
    await waitFor(() =>
      expect(mockActivateProject).toHaveBeenCalledWith({
        id: 'created',
        name: 'Created',
        workspaceId: 'default',
      }),
    );

    act(() => row.edit());
    expect(result.current.dialogs.edit.values).not.toHaveProperty('workspaceId');
    act(() => result.current.dialogs.edit.changeName('Renamed'));
    act(() => result.current.dialogs.edit.submit());
    await waitFor(() => expect(api.calls.updateProject).toHaveLength(1));
    expect(api.calls.updateProject[0]).toEqual([
      'one',
      expect.not.objectContaining({ workspaceId: expect.anything() }),
    ]);

    act(() => result.current.table.openCreateInWorkspace('labs'));
    expect(result.current.dialogs.create.source.values.workspaceId).toBe('labs');
  });

  it('routes a valid drag through move confirmation, then expands and restores focus', async () => {
    let resolveMove!: (value: { project: ProjectWithStats; provisioningWarnings: never[] }) => void;
    const pendingMove = new Promise<{
      project: ProjectWithStats;
      provisioningWarnings: never[];
    }>((resolve) => {
      resolveMove = resolve;
    });
    const labs = workspace('labs', 1, { name: 'Labs' });
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      workspaces: [workspace('default', 0, { projectCount: 1 }), labs],
      pairedDevices: [
        { kid: 'kid-1', label: 'Pixel' },
        { kid: 'kid-0', label: 'Pixel', olderEntry: true },
      ],
      overrides: { updateProject: () => pendingMove },
    });
    const { result, queryClient } = renderController(api);
    const actionsButton = document.createElement('button');
    actionsButton.id = 'project-actions-one';
    document.body.append(actionsButton);
    await readyRows(result);

    act(() => result.current.table.requestProjectMove('one', 'default'));
    expect(result.current.dialogs.move.open).toBe(false);
    expect(api.calls.updateProject).toHaveLength(0);

    act(() => {
      result.current.table.drag.start('one', 'default');
      result.current.table.drag.enterWorkspace('labs');
    });
    expect(result.current.table.drag).toMatchObject({
      projectId: 'one',
      sourceWorkspaceId: 'default',
      targetWorkspaceId: 'labs',
    });
    act(() => result.current.table.drag.dropOnWorkspace('labs'));
    expect(result.current.dialogs.move.open).toBe(true);
    expect(result.current.table.drag.projectId).toBeNull();
    expect(api.calls.updateProject).toHaveLength(0);
    await waitFor(() =>
      expect(result.current.dialogs.move.pairedDeviceImpact.devices).toEqual([
        { kid: 'kid-1', label: 'Pixel' },
      ]),
    );

    act(() => result.current.dialogs.move.confirm());
    await waitFor(() => expect(api.calls.updateProject).toHaveLength(1));
    expect(api.calls.updateProject[0]).toEqual(['one', { workspaceId: 'labs' }]);
    expect(
      queryClient.getQueryData<ProjectsQueryData>(projectsQueryKeys.list())?.items[0]?.workspaceId,
    ).toBe('labs');

    await act(async () => {
      resolveMove({
        project: { ...project('one'), workspaceId: 'labs' },
        provisioningWarnings: [],
      });
      await pendingMove;
    });
    await waitFor(() => expect(result.current.dialogs.move.open).toBe(false));
    expect(result.current.table.content.kind).toBe('ready');
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups.find((item) => item.id === 'labs')?.isExpanded).toBe(
      true,
    );
    expect(result.current.table.statusMessage).toBe('Project one moved to Labs.');
    expect(api.calls.listProjects.length).toBeGreaterThan(1);
    expect(api.calls.listWorkspaces.length).toBeGreaterThan(1);
    await waitFor(() => expect(actionsButton).toHaveFocus());
    actionsButton.remove();
  });

  it('clears a source-workspace drop without opening confirmation or mutating', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      workspaces: [workspace('default', 0, { projectCount: 1 }), workspace('labs', 1)],
    });
    const { result } = renderController(api);
    await readyRows(result);

    act(() => result.current.table.drag.start('one', 'default'));
    expect(result.current.table.drag.projectId).toBe('one');
    act(() => result.current.table.drag.dropOnWorkspace('default'));

    expect(result.current.table.drag.projectId).toBeNull();
    expect(result.current.dialogs.move.open).toBe(false);
    expect(api.calls.updateProject).toHaveLength(0);
  });

  it('rolls a failed move back, refreshes both queries, and announces the failure', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      workspaces: [workspace('default', 0, { projectCount: 1 }), workspace('labs', 1)],
      overrides: { updateProject: new Error('Move unavailable') },
    });
    const { result, queryClient } = renderController(api);
    await readyRows(result);

    act(() => result.current.table.requestProjectMove('one', 'labs'));
    act(() => {
      result.current.dialogs.move.confirm();
      result.current.dialogs.move.confirm();
    });

    await waitFor(() => expect(result.current.dialogs.move.open).toBe(false));
    expect(api.calls.updateProject).toHaveLength(1);
    expect(
      queryClient.getQueryData<ProjectsQueryData>(projectsQueryKeys.list())?.items[0]?.workspaceId,
    ).toBe('default');
    expect(result.current.table.statusMessage).toBe('Couldn’t move Project one. Move unavailable');
    expect(api.calls.listProjects.length).toBeGreaterThan(1);
    expect(api.calls.listWorkspaces.length).toBeGreaterThan(1);
  });

  it('renames and reorders by stable workspace identity, then deletes with explicit replacement', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [{ ...project('one'), workspaceId: 'labs' }] },
      workspaces: [
        workspace('default', 0),
        workspace('labs', 1, {
          name: 'Labs',
          projectCount: 1,
          deviceGrantCount: 2,
        }),
      ],
    });
    const { result } = renderController(api);
    await readyRows(result);
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    const labs = result.current.table.content.groups.find((item) => item.id === 'labs');
    act(() => labs?.rename());
    act(() => result.current.dialogs.workspaces.rename.changeName('Research'));
    act(() => result.current.dialogs.workspaces.rename.submit());
    await waitFor(() => {
      expect(result.current.table.content.kind).toBe('ready');
      if (result.current.table.content.kind !== 'ready') return;
      expect(result.current.table.content.groups[1]?.name).toBe('Research');
    });
    if (result.current.table.content.kind !== 'ready') throw new Error('expected ready projects');
    expect(result.current.table.content.groups[1]?.id).toBe('labs');

    act(() => {
      if (result.current.table.content.kind === 'ready') {
        result.current.table.content.groups[1]?.moveUp?.();
      }
    });
    await waitFor(() => expect(api.calls.reorderWorkspaces).toEqual([[['labs', 'default']]]));
    await waitFor(() => {
      expect(result.current.table.content.kind).toBe('ready');
      if (result.current.table.content.kind !== 'ready') return;
      expect(result.current.table.content.groups[0]?.id).toBe('labs');
    });

    act(() => {
      if (result.current.table.content.kind === 'ready') {
        result.current.table.content.groups.find((item) => item.id === 'labs')?.requestDelete?.();
      }
    });
    expect(result.current.dialogs.workspaces.delete.projectCount).toBe(1);
    expect(result.current.dialogs.workspaces.delete.deviceGrantCount).toBe(2);
    expect(result.current.dialogs.workspaces.delete.replacementWorkspaceId).toBe('default');
    act(() => result.current.dialogs.workspaces.delete.confirm());
    await waitFor(() => {
      expect(result.current.table.content.kind).toBe('ready');
      if (result.current.table.content.kind !== 'ready') return;
      expect(result.current.table.content.groups).toHaveLength(1);
    });
    expect(api.calls.deleteWorkspace).toEqual([['labs', 'default']]);
    await expect(api.listProjects()).resolves.toEqual(
      expect.objectContaining({
        items: [expect.objectContaining({ id: 'one', workspaceId: 'default' })],
      }),
    );
  });

  it.each([
    ['registry', undefined, [registryTemplate], 'Upgrade'],
    ['bundled', '2.0.0', [], 'Update'],
  ] as const)(
    'opens and cancels the %s upgrade through the configured wizard boundary',
    async (source, bundledUpgradeAvailable, templates, actionName) => {
      const upgradeProject: ProjectWithStats = {
        ...project('one'),
        bundledUpgradeAvailable,
        templateMetadata: { slug: 'starter', version: '1.0.0', source },
      };
      const api = new InMemoryProjectsPageApi({
        projects: { items: [upgradeProject] },
        templates: [...templates],
        upgradePreview: emptyPreview(),
      });
      const { result } = renderController(api);
      const [row] = await readyRows(result);

      act(() => row.upgrade?.());

      await waitFor(() => expect(result.current.dialogs.upgrade.wizard.open).toBe(true));
      await waitFor(() => expect(result.current.dialogs.upgrade.wizard.isLoading).toBe(false));
      expect(result.current.dialogs.upgrade.wizard.title).toBe(`${actionName} Project one`);
      expect(api.calls.loadUpgradePreview).toEqual([['one', '2.0.0']]);

      act(() => result.current.dialogs.upgrade.wizard.controller.cancel());
      await waitFor(() => expect(result.current.dialogs.upgrade.wizard.open).toBe(false));
    },
  );

  // The controller with the in-memory API exercises query readiness and wizard invalidation without HTTP.
  it.each([
    ['projects', projectsQueryKeys.templatesForUpgrade()],
    ['templates', projectsQueryKeys.list()],
  ] as const)('waits for %s before showing the template notice', async (pending, settledKey) => {
    const outdated = outdatedProject();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const api = new InMemoryProjectsPageApi({
      projects: { items: [outdated] },
      templates: [template],
      overrides:
        pending === 'projects'
          ? { listProjects: gate.then(() => ({ items: [outdated] })) }
          : { listTemplates: gate.then(() => [template]) },
    });
    const { result, queryClient } = renderController(api);
    await waitFor(() => expect(queryClient.getQueryState(settledKey)?.status).toBe('success'));
    expect(result.current.table.notice).toBeNull();
    await act(async () => {
      finish();
      await gate;
    });
    await waitFor(() => expect(noticeProjectIds(result)).toEqual(['one']));
  });

  it('keeps the notice independent of search and removes it after the last successful upgrade', async () => {
    const outdated = outdatedProject();
    let listed = outdated;
    const api = new InMemoryProjectsPageApi({
      upgradePreview: emptyPreview(),
      importDryRunResult: {
        dryRun: true,
        readiness: { ready: true, issues: [] },
        missingProviders: [],
        counts: { toImport: {}, toDelete: {} },
      },
      overrides: {
        listProjects: () => ({ items: [listed] }),
        commitUpgrade: () => {
          listed = {
            ...outdated,
            bundledUpgradeAvailable: null,
            templateMetadata: { slug: 'starter', source: 'bundled', version: '2.0.0' },
          };
          return { success: true, newVersion: '2.0.0' };
        },
      },
    });
    const { result } = renderController(api);
    await waitFor(() => expect(noticeProjectIds(result)).toEqual(['one']));
    act(() => result.current.table.changeSearch('no matches'));
    expect(await readyRows(result)).toHaveLength(0);
    expect(noticeProjectIds(result)).toEqual(['one']);
    act(() => result.current.table.notice!.items[0].update!());
    await waitFor(() => expect(result.current.dialogs.upgrade.wizard.isLoading).toBe(false));
    expect(result.current.dialogs.upgrade.wizard.open).toBe(true);
    expect(api.calls.loadUpgradePreview).toEqual([['one', '2.0.0']]);
    await advanceWizard(
      () => result.current.dialogs.upgrade.wizard.controller,
      result.current.dialogs.upgrade.wizard.controller.totalSteps,
    );
    await waitFor(() =>
      expect(result.current.dialogs.upgrade.wizard.controller.canProceed).toBe(true),
    );
    act(() => result.current.dialogs.upgrade.wizard.controller.submit());
    await waitFor(() =>
      expect(result.current.dialogs.upgrade.result?.result).toEqual({
        success: true,
        newVersion: '2.0.0',
      }),
    );
    await waitFor(() => expect(result.current.table.notice).toBeNull());
    expect(api.calls.commitUpgrade).toEqual([
      ['one', expect.objectContaining({ targetVersion: '2.0.0' })],
    ]);
  });

  describe('template upgrade of a connected project', () => {
    const upgradeApi = (overrides: ConstructorParameters<typeof InMemoryProjectsPageApi>[0] = {}) =>
      new InMemoryProjectsPageApi({
        upgradePreview: emptyPreview(),
        importDryRunResult: {
          dryRun: true,
          readiness: { ready: true, issues: [] },
          missingProviders: [],
          counts: { toImport: {}, toDelete: {} },
        },
        ...overrides,
        overrides: { listProjects: () => ({ items: [outdatedProject()] }), ...overrides.overrides },
      });

    async function submitUpgrade(result: ReturnType<typeof renderController>['result']) {
      const [row] = await readyRows(result);
      act(() => row.upgrade?.());
      await waitFor(() => expect(result.current.dialogs.upgrade.wizard.isLoading).toBe(false));
      await advanceWizard(
        () => result.current.dialogs.upgrade.wizard.controller,
        result.current.dialogs.upgrade.wizard.controller.totalSteps,
      );
      await waitFor(() =>
        expect(result.current.dialogs.upgrade.wizard.controller.canProceed).toBe(true),
      );
      act(() => result.current.dialogs.upgrade.wizard.controller.submit());
      await waitFor(() => expect(result.current.dialogs.upgrade.result).not.toBeNull());
    }

    it('loads a fresh preview from the VM after the project connects', async () => {
      const api = upgradeApi();
      const { result, rerender } = renderController(api);

      const [homeRow] = await readyRows(result);
      act(() => homeRow.upgrade?.());
      await waitFor(() => expect(api.backends.loadUpgradePreview).toEqual([HOME_BACKEND]));
      act(() => result.current.dialogs.upgrade.wizard.onOpenChange(false));

      mockBindings = new Map([
        ['one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' }],
      ]);
      rerender();
      const [remoteRow] = await readyRows(result);
      act(() => remoteRow.upgrade?.());

      await waitFor(() =>
        expect(api.backends.loadUpgradePreview).toEqual([HOME_BACKEND, 'remote-1']),
      );
    });

    it('runs every wizard call on the VM, then pulls without holding the result dialog', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      let finishPull!: () => void;
      const api = upgradeApi({
        overrides: {
          commitUpgrade: { success: true, newVersion: '2.0.0' },
          pullRemoteProject: () => new Promise<void>((resolve) => (finishPull = resolve)),
        },
      });
      const { result } = renderController(api);

      await submitUpgrade(result);

      expect(api.backends.loadUpgradePreview).toEqual(['remote-1']);
      expect(api.backends.runImportDryRun.every((b) => b === 'remote-1')).toBe(true);
      expect(api.backends.commitUpgrade).toEqual(['remote-1']);
      expect(api.calls.pullRemoteProject).toEqual([['one']]);
      expect(result.current.dialogs.upgrade.result?.backend).toBe('remote-1');

      const listedBefore = api.calls.listProjects.length;
      await act(async () => finishPull());
      await waitFor(() => expect(api.calls.listProjects.length).toBeGreaterThan(listedBefore));
    });

    it('still refreshes the projects list when the pull fails', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      const api = upgradeApi({
        overrides: {
          commitUpgrade: { success: true, newVersion: '2.0.0' },
          pullRemoteProject: new Error('host unreachable'),
        },
      });
      const { result } = renderController(api);

      await readyRows(result);
      const listedBefore = api.calls.listProjects.length;
      await submitUpgrade(result);

      await waitFor(() => expect(api.calls.pullRemoteProject).toHaveLength(1));
      await waitFor(() => expect(api.calls.listProjects.length).toBeGreaterThan(listedBefore));
    });

    it('pulls after an automatic restore on the VM', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      const api = upgradeApi({
        overrides: {
          commitUpgrade: { success: false, error: 'Import failed', restored: true },
        },
      });
      const { result } = renderController(api);

      await submitUpgrade(result);

      expect(api.calls.pullRemoteProject).toEqual([['one']]);
    });

    it('pulls after a manual restore of a VM upgrade', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      const api = upgradeApi({
        overrides: {
          commitUpgrade: {
            success: false,
            error: 'Import failed',
            restored: false,
            backupId: 'backup-1',
          },
        },
      });
      const { result } = renderController(api);

      await submitUpgrade(result);
      expect(api.calls.pullRemoteProject).toEqual([]);
      act(() => result.current.dialogs.upgrade.result?.restored());

      expect(api.calls.pullRemoteProject).toEqual([['one']]);
    });

    it('keeps a home project on home and never pulls', async () => {
      const api = upgradeApi({
        overrides: { commitUpgrade: { success: true, newVersion: '2.0.0' } },
      });
      const { result } = renderController(api);

      await submitUpgrade(result);

      expect(api.backends.loadUpgradePreview).toEqual(['home']);
      expect(api.backends.commitUpgrade).toEqual(['home']);
      expect(result.current.dialogs.upgrade.result?.backend).toBe('home');
      expect(api.calls.pullRemoteProject).toEqual([]);
    });

    it('keeps the Upgrade action locked until the remote bindings have loaded', async () => {
      mockBindingsLoaded = false;
      const { result } = renderController(upgradeApi());

      const [row] = await readyRows(result);
      expect(row.upgrade).toBeUndefined();
      expect(row.upgradeLock).toEqual({ message: 'Checking remote connections…' });
      await waitFor(() =>
        expect(result.current.table.notice?.items[0].lockMessage).toBe(
          'Checking remote connections…',
        ),
      );
    });
  });

  describe('import into a connected project', () => {
    const importApi = (overrides: ConstructorParameters<typeof InMemoryProjectsPageApi>[0] = {}) =>
      new InMemoryProjectsPageApi({
        projects: { items: [project('one')] },
        templates: [template],
        setupPreview: emptyPreview(),
        templateContents: { starter: { marker: 'home-starter' } },
        importDryRunResult: {
          dryRun: true,
          missingProviders: [],
          counts: { toImport: {}, toDelete: {} },
        },
        importResult: { success: true, counts: { imported: {}, deleted: {} }, mappings: {} },
        ...overrides,
      });

    async function submitTemplateImport(result: ReturnType<typeof renderController>['result']) {
      const [row] = await readyRows(result);
      act(() => row.startImport());
      act(() => result.current.dialogs.import.source.selectTemplate('starter'));
      act(() => result.current.dialogs.import.source.importTemplate());
      await waitFor(() =>
        expect(result.current.dialogs.import.wizard.controller.canProceed).toBe(true),
      );
      act(() => result.current.dialogs.import.wizard.controller.submit());
    }

    it('runs the import on the VM, then pulls without holding the result dialog', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      let finishPull!: () => void;
      const api = importApi({
        overrides: {
          pullRemoteProject: () => new Promise<void>((resolve) => (finishPull = resolve)),
        },
      });
      const { result } = renderController(api);

      await submitTemplateImport(result);
      await waitFor(() => expect(result.current.dialogs.import.result).not.toBeNull());

      expect(api.calls.readHomeTemplateContent).toEqual([['starter', undefined]]);
      expect(api.calls.loadSetupPreview).toEqual([[{ rawContent: { marker: 'home-starter' } }]]);
      expect(api.backends.loadSetupPreview).toEqual(['remote-1']);
      expect(api.backends.runImportDryRun.every((backend) => backend === 'remote-1')).toBe(true);
      expect(api.backends.commitImport).toEqual(['remote-1']);
      expect(api.calls.pullRemoteProject).toEqual([['one']]);

      const listedBefore = api.calls.listProjects.length;
      await act(async () => finishPull());
      await waitFor(() => expect(api.calls.listProjects.length).toBeGreaterThan(listedBefore));
    });

    it('does not pull after an import that could not start on the VM', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      const api = importApi({
        importResult: { success: false, mutationStarted: false, error: 'Sessions are active' },
      });
      const { result } = renderController(api);

      await submitTemplateImport(result);
      await waitFor(() => expect(api.calls.commitImport).toHaveLength(1));

      expect(result.current.dialogs.import.result).toBeNull();
      expect(api.calls.pullRemoteProject).toEqual([]);
    });

    it('keeps a home project on home and never pulls', async () => {
      const api = importApi();
      const { result } = renderController(api);

      await submitTemplateImport(result);
      await waitFor(() => expect(result.current.dialogs.import.result).not.toBeNull());

      expect(api.calls.readHomeTemplateContent).toEqual([]);
      expect(api.calls.loadSetupPreview).toEqual([[{ slug: 'starter' }]]);
      expect(api.backends.commitImport).toEqual(['home']);
      expect(api.calls.pullRemoteProject).toEqual([]);
    });

    it('shows the server message of a failed preview for Import and Upgrade', async () => {
      mockBindings.set('one', { projectId: 'one', remoteId: 'remote-1', state: 'remote' });
      const offline = new Error('Remote "vm-1" is offline');
      const api = importApi({
        overrides: {
          listProjects: () => ({ items: [outdatedProject()] }),
          readHomeTemplateContent: { marker: 'home-starter' },
          loadSetupPreview: offline,
          loadUpgradePreview: offline,
        },
      });
      const { result } = renderController(api);

      const [row] = await readyRows(result);
      act(() => row.startImport());
      act(() => result.current.dialogs.import.source.selectTemplate('starter'));
      act(() => result.current.dialogs.import.source.importTemplate());
      await waitFor(() =>
        expect(result.current.dialogs.import.wizard.errorMessage).toBe('Remote "vm-1" is offline'),
      );
      act(() => result.current.dialogs.import.wizard.onOpenChange(false));

      act(() => row.upgrade?.());
      await waitFor(() =>
        expect(result.current.dialogs.upgrade.wizard.errorMessage).toBe('Remote "vm-1" is offline'),
      );
    });
  });

  // The runtime cache is the controller's real boot signal; useRuntime.spec owns socket-to-runtime.
  // Notice stores live for the page (module) lifetime, so this test dismisses its own slug only.
  it('refetches upgrade targets on a new boot so a dismissed notice returns for the next target', async () => {
    let target = '2.0.0';
    const api = new InMemoryProjectsPageApi({
      overrides: { listProjects: () => ({ items: [outdatedProject(target, 'restart-starter')] }) },
    });
    const { result, queryClient } = renderController(api);
    await waitFor(() => expect(result.current.table.notice?.items[0].targetVersion).toBe('2.0.0'));
    act(() => result.current.table.notice!.dismissUntilNewItems());
    expect(result.current.table.notice).toBeNull();
    target = '3.0.0';
    act(() => {
      queryClient.setQueryData(runtimeInfoQueryKey, { bootId: 'next-boot', version: '1' });
    });
    await waitFor(() => expect(result.current.table.notice?.items[0].targetVersion).toBe('3.0.0'));
  });

  it('honors an HTTP-success path result whose exists field is false', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      pathStats: { '/work/missing': { exists: false, isFile: false } },
    });
    const { result } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.edit());
    await act(async () => {
      await result.current.dialogs.edit.changeRootPath('/work/missing');
    });
    expect(result.current.dialogs.edit.pathValidation).toEqual({
      isAbsolute: true,
      exists: false,
      checked: true,
    });
  });

  it('restores the project and confirms only the latest checkout report until the dialog closes', async () => {
    const reports = ['first', 'second', 'third'].map((name) => ({
      discardToken: name,
      checkouts: [
        {
          name,
          kind: 'track',
          state: 'work',
          path: '/repo/' + name,
          files: [],
          differingEnvFiles: [],
          reason: 'Unsaved work',
          localWork: [{ path: 'lib', reason: 'Submodule lib has no remote.', identity: name }],
        },
      ],
    }));
    reports.splice(2, 0, { discardToken: 'empty', checkouts: [] });
    let attempt = 0;
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      overrides: {
        deleteProject: () => {
          const details = reports[attempt++];
          if (details)
            throw new SessionApiError('Review checkouts', 409, {
              code: 'PROJECT_CHECKOUTS_NOT_CLEAN',
              details,
              statusCode: 409,
              message: 'Review checkouts',
              path: '/api/projects/one',
              timestamp: '',
            });
        },
      },
    });
    const { result, queryClient } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.requestDelete());
    for (const report of reports) {
      act(() => result.current.dialogs.delete.confirm());
      await waitFor(() => expect(result.current.dialogs.delete.refusal).toEqual(report));
      expect(result.current.dialogs.delete.open).toBe(true);
      expect(
        queryClient.getQueryData<ProjectsQueryData>(projectsQueryKeys.list())?.items,
      ).toHaveLength(1);
    }
    expect(mockToast).not.toHaveBeenCalled();
    act(() => result.current.dialogs.delete.onOpenChange(false));
    act(() => row.requestDelete());
    expect(result.current.dialogs.delete.refusal).toBeUndefined();
    act(() => result.current.dialogs.delete.confirm());
    await waitFor(() => expect(result.current.dialogs.delete.open).toBe(false));
    expect(api.calls.deleteProject).toEqual([
      ['one'],
      ['one', 'first'],
      ['one', 'second'],
      ['one'],
      ['one'],
    ]);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Project deleted successfully' }),
    );
  });

  it('rolls delete back, closes confirmation, and reports the current error', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      overrides: { deleteProject: new Error('Delete unavailable') },
    });
    const { result, queryClient } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.requestDelete());
    act(() => result.current.dialogs.delete.confirm());

    await waitFor(() => expect(result.current.dialogs.delete.open).toBe(false));
    expect(
      queryClient.getQueryData<{ items: ProjectWithStats[] }>(projectsQueryKeys.list())?.items,
    ).toHaveLength(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Error',
      description: 'Delete unavailable',
      variant: 'destructive',
    });
  });

  it('waits for list success before URL creation and permits a later successful retry', async () => {
    let attempts = 0;
    const api = new InMemoryProjectsPageApi({
      overrides: {
        listProjects: () => {
          attempts += 1;
          if (attempts === 1) throw new Error('Offline');
          return { items: [] };
        },
      },
    });
    const { result } = renderController(api, {
      initialEntry: '/projects?newProjectPath=/work/new/',
    });
    await waitFor(() => expect(result.current.table.content.kind).toBe('unavailable'));
    expect(result.current.dialogs.create.source.open).toBe(false);

    if (result.current.table.content.kind !== 'unavailable') {
      throw new Error('expected unavailable projects');
    }
    act(
      () =>
        result.current.table.content.kind === 'unavailable' && result.current.table.content.retry(),
    );
    await waitFor(() => expect(result.current.dialogs.create.source.open).toBe(true));
    expect(result.current.dialogs.create.source.values.rootPath).toBe('/work/new/');
    expect(result.current.dialogs.create.source.values.name).toBe('new');
    expect(api.calls.listProjects.length).toBeGreaterThan(1);
    expect(api.calls.listWorkspaces.length).toBeGreaterThan(1);
  });

  it('does not URL-open creation for an existing normalized path', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one', '/work/existing')] },
    });
    const { result } = renderController(api, {
      initialEntry: '/projects?projectPath=/work/existing/',
    });
    await readyRows(result);
    expect(result.current.dialogs.create.source.open).toBe(false);
  });

  it('retries provider mapping with the complete submitted wizard payload', async () => {
    let createCount = 0;
    const mappingRequired: CreateFromTemplateResponse = {
      success: false,
      providerMappingRequired: {
        missingProviders: ['claude'],
        familyAlternatives: [
          {
            familySlug: 'reasoning',
            defaultProvider: 'claude',
            defaultProviderAvailable: false,
            availableProviders: ['codex'],
            hasAlternatives: true,
          },
        ],
        canImport: true,
      },
    };
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: configuredPreview(),
      overrides: {
        createFromTemplate: () => {
          createCount += 1;
          return createCount === 1
            ? mappingRequired
            : {
                success: true,
                project: { id: 'created', name: 'Created', workspaceId: 'default' },
              };
        },
      },
    });
    const { result } = renderController(api);
    await readyRows(result);
    await submitCreate(result);
    await waitFor(() => expect(result.current.dialogs.create.providerMapping).not.toBeNull());
    const firstPayload = api.calls.createFromTemplate[0][0];
    expect(firstPayload.selectedProviderNames).toEqual(['codex']);
    expect(firstPayload.presetName).toBe('balanced');
    expect(firstPayload.teamOverrides).toHaveLength(1);

    act(() => result.current.dialogs.create.providerMapping?.confirm({ reasoning: 'codex' }));
    await waitFor(() => expect(api.calls.createFromTemplate).toHaveLength(2));
    expect(api.calls.createFromTemplate[1][0]).toEqual({
      ...firstPayload,
      familyProviderMappings: { reasoning: 'codex' },
    });
  });

  it('reuses the selected template preview when the create wizard opens', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
    });
    const { result } = renderController(api);
    await readyRows(result);
    act(() => result.current.table.openCreate());
    await waitFor(() =>
      expect(result.current.dialogs.create.source.selectedTemplatePreview).not.toBeNull(),
    );
    act(() => {
      result.current.dialogs.create.source.changeRootPath('/work/created');
    });
    act(() => result.current.dialogs.create.source.submit());
    await waitFor(() => expect(result.current.dialogs.create.wizard.isLoading).toBe(false));

    expect(result.current.dialogs.create.wizard.open).toBe(true);
    expect(api.calls.loadSetupPreview).toEqual([[{ slug: 'starter' }]]);
  });

  it('reads the setup preview again for each opening of the Create dialog', async () => {
    // The preview holds the installed providers. A provider added between two openings must show.
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
    });
    const { result } = renderController(api);
    await readyRows(result);
    act(() => result.current.table.openCreate());
    await waitFor(() => expect(api.calls.loadSetupPreview).toHaveLength(1));

    act(() => result.current.dialogs.create.source.onOpenChange(false));
    act(() => result.current.table.openCreate());
    await waitFor(() => expect(api.calls.loadSetupPreview).toHaveLength(2));
  });

  it('hands template and file import sources to the active import wizard', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
    });
    const { result } = renderController(api);
    let [row] = await readyRows(result);
    act(() => row.startImport());
    act(() => result.current.dialogs.import.source.selectTemplate('starter'));
    act(() => result.current.dialogs.import.source.importTemplate());
    await waitFor(() => expect(api.calls.loadSetupPreview).toHaveLength(1));
    expect(api.calls.loadSetupPreview[0][0]).toEqual({ slug: 'starter' });

    act(() => result.current.dialogs.import.wizard.onOpenChange(false));
    [row] = await readyRows(result);
    act(() => row.startImport());
    await act(async () => {
      await result.current.dialogs.import.selectFile({
        text: async () => JSON.stringify({ version: 1, teams: [] }),
      } as File);
    });
    await waitFor(() => expect(api.calls.loadSetupPreview).toHaveLength(2));
    expect(api.calls.loadSetupPreview[1][0]).toEqual({
      rawContent: { version: 1, teams: [] },
    });
  });

  it('shows the server option-name refusal from the create wizard', async () => {
    const message =
      'Profile "Team Reviewer" has options with the same name ("Standard", "standard").';
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
    });
    jest.spyOn(api, 'createFromTemplate').mockRejectedValue(new Error(message));
    const { result } = renderController(api);
    await readyRows(result);
    await submitCreate(result);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: message, variant: 'destructive' }),
      ),
    );
  });

  it('uses the exact destructive toast for invalid import JSON', async () => {
    const api = new InMemoryProjectsPageApi({ projects: { items: [project('one')] } });
    const { result } = renderController(api);
    const [row] = await readyRows(result);
    act(() => row.startImport());
    await act(async () => {
      await result.current.dialogs.import.selectFile({ text: async () => '{invalid' } as File);
    });
    expect(mockToast).toHaveBeenCalledWith({
      title: 'Import failed',
      description: 'Unable to read or parse the selected JSON file.',
      variant: 'destructive',
    });
  });

  it('reports prompt-transfer success and routes provider warnings semantically', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
      createResult: {
        success: true,
        project: { id: 'created', name: 'Created', workspaceId: 'default' },
        promptTransfer: { imported: 2, deleted: 0, preserved: 1, skipped: 1 },
        warnings: [
          {
            type: 'provider_mismatch',
            originalProvider: 'claude',
            substituteProvider: 'codex',
            agentNames: ['Coder'],
          },
        ],
      },
    });
    const { result } = renderController(api);
    await readyRows(result);
    await submitCreate(result);
    await waitFor(() => expect(result.current.dialogs.create.warning.open).toBe(true));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Success',
        description: expect.stringContaining('1 preserved, 1 skipped'),
      }),
    );
    expect(mockNavigate).not.toHaveBeenCalled();
    act(() => result.current.dialogs.create.warning.navigate('/chat'));
    expect(mockNavigate).toHaveBeenCalledWith('/chat');
  });

  it('keeps structured prompt failure destructive and terminally closes the rendered flow', async () => {
    const api = new InMemoryProjectsPageApi({
      projects: { items: [project('one')] },
      templates: [template],
      setupPreview: emptyPreview(),
      overrides: {
        createFromTemplate: {
          success: false,
          mutationStarted: false,
          error: 'Template profiles reference excluded prompts',
          promptReferenceValidation: {
            code: 'skipped_prompt_references',
            promptTitles: ['Private SOP'],
            issues: [{ promptTitle: 'Private SOP', profileNames: ['Coder'] }],
          },
        },
      },
    });
    const { result } = renderController(api);
    await readyRows(result);
    await submitCreate(result);

    await waitFor(() => expect(result.current.dialogs.create.wizard.open).toBe(false));
    expect(result.current.dialogs.create.source.open).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Project creation blocked',
        description: expect.stringContaining('"Private SOP" (profiles: Coder)'),
        variant: 'destructive',
      }),
    );
  });
});
