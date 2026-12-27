import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, act, within } from '@testing-library/react';
import { agentQueryKeys } from '@/ui/lib/agents';
import { AgentsPage } from './AgentsPage';

const toastSpy = jest.fn();
const useSelectedProjectMock = jest.fn();

jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: toastSpy }),
}));

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => useSelectedProjectMock(),
}));

let capturedSocketHandlers: Record<string, (...args: unknown[]) => void> = {};
const mockSocketEmit = jest.fn();
const mockSocket = {
  connected: false,
  emit: mockSocketEmit,
  on: jest.fn(),
  off: jest.fn(),
};

jest.mock('@/ui/hooks/useAppSocket', () => ({
  useAppSocket: (handlers: Record<string, (...args: unknown[]) => void>) => {
    capturedSocketHandlers = handlers;
    return mockSocket;
  },
}));

const baseProfile = {
  id: 'profile-1',
  name: 'Default Profile',
  providerId: 'provider-1',
  promptCount: 0,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

const baseProvider = {
  id: 'provider-1',
  name: 'claude',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
};

const agentProfile = {
  ...baseProfile,
  provider: { id: baseProvider.id, name: baseProvider.name },
};

const baseAgent = {
  id: 'agent-1',
  projectId: 'project-1',
  profileId: baseProfile.id,
  name: 'Agent One',
  isProjectOwner: false,
  type: 'agent' as const,
  modelOverride: null,
  effortOverride: null,
  providerConfigId: 'config-1',
  providerConfig: {
    id: 'config-1',
    name: 'default',
    providerId: baseProvider.id,
    providerName: baseProvider.name,
    model: null,
    effort: null,
  },
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  profile: agentProfile,
};

type TestAgent = Omit<typeof baseAgent, 'modelOverride' | 'effortOverride' | 'providerConfigId'> & {
  modelOverride: string | null;
  effortOverride: string | null;
  providerConfigId: string;
  description?: string | null;
};

const projectSelectionValue = {
  projects: [],
  projectsLoading: false,
  projectsError: false,
  refetchProjects: jest.fn(),
  selectedProjectId: 'project-1',
  selectedProject: { id: 'project-1', name: 'Project Alpha' },
  setSelectedProjectId: jest.fn(),
};

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return { Wrapper, queryClient };
}

function buildFetchMock(overrides?: {
  onUpdate?: () => Promise<Response> | Response;
  agents?: Array<TestAgent>;
  configIds?: string[];
  /** Providers that apply an effort only with a model. */
  modelRequiredProviders?: string[];
}) {
  let currentAgents: TestAgent[] = overrides?.agents?.map((agent) => ({ ...agent })) ?? [
    { ...baseAgent },
  ];
  const providerIdOf = (configId: string) =>
    configId === 'config-other' ? 'provider-2' : baseProvider.id;
  /** As the server does, the row describes the config that the agent has now. */
  const enriched = (agent: TestAgent) => ({
    ...agent,
    providerConfig: {
      ...agent.providerConfig,
      id: agent.providerConfigId,
      providerId: providerIdOf(agent.providerConfigId),
    },
  });
  return jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();

    // Provider configs endpoint (must be before general /api/profiles match)
    if (url.match(/\/api\/profiles\/[^/]+\/provider-configs/)) {
      return {
        ok: true,
        json: async () =>
          (overrides?.configIds ?? ['config-1']).map((id) => ({
            id,
            profileId: baseProfile.id,
            providerId: providerIdOf(id),
            name: id === 'config-1' ? 'default' : id,
            options: null,
            env: null,
            createdAt: '2024-01-01T00:00:00.000Z',
            updatedAt: '2024-01-01T00:00:00.000Z',
          })),
      } as Response;
    }

    if (/^\/api\/providers\/[^/]+\/models$/.test(url)) {
      return {
        ok: true,
        json: async () => ['model-a', 'model-b'].map((name) => ({ id: name, name })),
      } as Response;
    }

    const efforts = url.match(/^\/api\/providers\/([^/]+)\/efforts$/);
    if (efforts) {
      return {
        ok: true,
        json: async () => ({
          supportsEffort: true,
          requiresModelForEffort: overrides?.modelRequiredProviders?.includes(efforts[1]) ?? false,
          efforts: ['low', 'high'].map((name, position) => ({ id: name, name, position })),
        }),
      } as Response;
    }

    if (url.startsWith('/api/profiles')) {
      return {
        ok: true,
        json: async () => ({ items: [baseProfile], total: 1 }),
      } as Response;
    }

    if (url === '/api/providers') {
      return {
        ok: true,
        json: async () => ({ items: [baseProvider], total: 1 }),
      } as Response;
    }

    if (/^\/api\/agents\/[^/?]+$/.test(url) && !init?.method) {
      const agent = currentAgents.find(({ id }) => url.endsWith(`/${id}`));
      return { ok: true, json: async () => agent } as Response;
    }

    if (url.startsWith('/api/agents') && (!init || init.method === undefined)) {
      return {
        ok: true,
        json: async () => ({
          items: currentAgents.map(enriched),
          total: currentAgents.length,
        }),
      } as Response;
    }

    if (url.startsWith('/api/agents/') && init?.method === 'PATCH') {
      if (overrides?.onUpdate) {
        return overrides.onUpdate();
      }

      const id = url.slice('/api/agents/'.length);
      const body = JSON.parse(String(init.body ?? '{}')) as Partial<TestAgent>;
      currentAgents = currentAgents.map((agent) => {
        if (agent.id === id) return { ...agent, ...body };
        return body.isProjectOwner ? { ...agent, isProjectOwner: false } : agent;
      });
      const { type, providerConfig, ...updatedAgent } = currentAgents.find(
        (agent) => agent.id === id,
      )!;
      return {
        ok: true,
        json: async () => updatedAgent,
      } as Response;
    }

    if (url.match(/\/api\/projects\/[^/]+\/presets/)) {
      return {
        ok: true,
        json: async () => ({ presets: [] }),
      } as Response;
    }

    return {
      ok: true,
      json: async () => ({}),
    } as Response;
  });
}

describe('AgentsPage', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    toastSpy.mockClear();
    mockSocketEmit.mockClear();
    mockSocket.connected = false;
    capturedSocketHandlers = {};
    useSelectedProjectMock.mockReturnValue(projectSelectionValue);
  });

  afterEach(() => {
    if (originalFetch) {
      global.fetch = originalFetch;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (global as unknown as { fetch?: unknown }).fetch;
    }
  });

  // The page and real cache exercise the PATCH/refetch ordering that can lose enriched fields.
  it('saves edits, closes the dialog and retains the enriched row after the refetch', async () => {
    const fetchMock = buildFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent One');

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));

    const nameInput = await screen.findByLabelText(/name/i);
    fireEvent.change(nameInput, { target: { value: 'Agent One Updated' } });

    const saveButton = screen.getByRole('button', { name: /save changes/i });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/agents/${baseAgent.id}`,
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ name: 'Agent One Updated' }),
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Agent One Updated')).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByText('Edit Agent')).not.toBeInTheDocument();
    });
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Agent updated' }));
    expect(queryClient.getQueryData(agentQueryKeys.withGuests('project-1'))).toMatchObject({
      items: [
        {
          id: baseAgent.id,
          name: 'Agent One Updated',
          type: 'agent',
          providerConfig: baseAgent.providerConfig,
        },
      ],
    });
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => String(url).includes('includeGuests=true') && !init?.method,
      ).length,
    ).toBeGreaterThanOrEqual(2);

    queryClient.clear();
  });

  it('reverts optimistic edit and surfaces error toast on failure', async () => {
    let resolvePatch: ((value: Response) => void) | undefined;
    const fetchMock = buildFetchMock({
      onUpdate: () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent One');
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));

    const nameInput = await screen.findByLabelText(/name/i);
    fireEvent.change(nameInput, { target: { value: 'Agent One Updated' } });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    });

    await waitFor(() => {
      expect(screen.getByText('Agent One Updated')).toBeInTheDocument();
    });

    expect(resolvePatch).toBeDefined();
    resolvePatch?.({
      ok: false,
      json: async () => ({ message: 'Failed to update agent' }),
    } as Response);

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Update failed' }));
    });

    await waitFor(() => {
      expect(screen.getByText('Agent One')).toBeInTheDocument();
    });
    expect(screen.getByText('Edit Agent')).toBeInTheDocument();

    queryClient.clear();
  });

  it('optimistically hands the project owner designation from agent A to agent B', async () => {
    let resolvePatch: ((value: Response) => void) | undefined;
    const ownerAgent = { ...baseAgent, isProjectOwner: true };
    const nextAgent = { ...baseAgent, id: 'agent-2', name: 'Agent Two', isProjectOwner: false };
    const fetchMock = buildFetchMock({
      agents: [ownerAgent, nextAgent],
      onUpdate: () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent Two');
    const ownerCard = screen.getByTestId('agent-card-agent-1');
    const nextCard = screen.getByTestId('agent-card-agent-2');
    expect(within(ownerCard).getByText('Project owner')).toBeInTheDocument();
    expect(within(nextCard).queryByText('Project owner')).not.toBeInTheDocument();

    fireEvent.click(within(nextCard).getByRole('button', { name: /edit/i }));
    const ownerCheckbox = await screen.findByRole('checkbox', { name: /project owner/i });
    expect(ownerCheckbox).not.toBeChecked();
    fireEvent.click(ownerCheckbox);
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(within(ownerCard).queryByText('Project owner')).not.toBeInTheDocument();
      expect(within(nextCard).getByText('Project owner')).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agents/agent-2',
      expect.objectContaining({
        method: 'PATCH',
        body: expect.stringContaining('"isProjectOwner":true'),
      }),
    );

    resolvePatch?.({
      ok: true,
      json: async () => ({ ...nextAgent, isProjectOwner: true }),
    } as Response);
    await waitFor(() => expect(screen.queryByText('Edit Agent')).not.toBeInTheDocument());

    queryClient.clear();
  });

  it('rolls back the owner handoff when the PATCH fails', async () => {
    let resolvePatch: ((value: Response) => void) | undefined;
    const ownerAgent = { ...baseAgent, isProjectOwner: true };
    const nextAgent = { ...baseAgent, id: 'agent-2', name: 'Agent Two', isProjectOwner: false };
    const fetchMock = buildFetchMock({
      agents: [ownerAgent, nextAgent],
      onUpdate: () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent Two');
    const ownerCard = screen.getByTestId('agent-card-agent-1');
    const nextCard = screen.getByTestId('agent-card-agent-2');
    fireEvent.click(within(nextCard).getByRole('button', { name: /edit/i }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /project owner/i }));
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(within(ownerCard).queryByText('Project owner')).not.toBeInTheDocument();
      expect(within(nextCard).getByText('Project owner')).toBeInTheDocument();
    });

    resolvePatch?.({
      ok: false,
      json: async () => ({ message: 'Failed to update agent' }),
    } as Response);

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Update failed' }));
      expect(within(ownerCard).getByText('Project owner')).toBeInTheDocument();
      expect(within(nextCard).queryByText('Project owner')).not.toBeInTheDocument();
    });

    queryClient.clear();
  });

  describe('saves only the changed fields', () => {
    const stored: TestAgent = {
      ...baseAgent,
      description: 'Stored description',
      modelOverride: 'model-a',
      effortOverride: 'low',
    };

    async function openEditor(options: Parameters<typeof buildFetchMock>[0]) {
      const fetchMock = buildFetchMock(options);
      global.fetch = fetchMock as unknown as typeof fetch;
      const { Wrapper, queryClient } = createWrapper();
      render(<AgentsPage />, { wrapper: Wrapper });
      const card = await screen.findByTestId('agent-card-agent-1');
      fireEvent.click(within(card).getByRole('button', { name: /edit/i }));
      await screen.findByRole('option', { name: 'model-b' });
      await screen.findByRole('option', { name: 'high' });
      /** Another view saves these values, and this page refetches the list. */
      const changeElsewhere = async (id: string, changes: Partial<TestAgent>) => {
        await fetchMock(`/api/agents/${id}`, { method: 'PATCH', body: JSON.stringify(changes) });
        fetchMock.mockClear();
        await act(() => queryClient.invalidateQueries({ queryKey: ['agents', 'project-1'] }));
      };
      const save = async () => {
        fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() => expect(screen.queryByText('Edit Agent')).not.toBeInTheDocument());
        const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
        return JSON.parse(String(patch![1]!.body)) as Record<string, unknown>;
      };
      const agents = () =>
        queryClient.getQueryData<{ items: TestAgent[] }>(agentQueryKeys.withGuests('project-1'))!
          .items;
      /** Saves and expects a refusal: the dialog stays open and nothing is written. */
      const refusedSave = async (message = /configuration changed while you were editing/i) => {
        fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
        await waitFor(() =>
          expect(toastSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              title: 'Update failed',
              description: expect.stringMatching(message),
            }),
          ),
        );
        expect(screen.getByText('Edit Agent')).toBeInTheDocument();
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
      };
      return { fetchMock, changeElsewhere, save, refusedSave, agents };
    }

    const change = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });

    it('keeps a Project Owner that changed elsewhere, also while the save runs', async () => {
      let resolvePatch: ((value: Response) => void) | undefined;
      let hold = false;
      const second = { ...baseAgent, id: 'agent-2', name: 'Agent Two' };
      const { fetchMock, changeElsewhere, agents } = await openEditor({
        agents: [{ ...stored, isProjectOwner: true }, second],
      });
      await changeElsewhere('agent-2', { isProjectOwner: true });
      const serve = fetchMock.getMockImplementation()!;
      hold = true;
      fetchMock.mockImplementation((input, init) =>
        hold && init?.method === 'PATCH'
          ? new Promise<Response>((resolve) => {
              resolvePatch = resolve;
            })
          : serve(input, init),
      );

      change(/description/i, 'New description');
      fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
      await waitFor(() => expect(resolvePatch).toBeDefined());
      const owners = () => agents().map(({ id, isProjectOwner }) => [id, isProjectOwner]);
      expect(agents()[0]!.description).toBe('New description');
      expect(owners()).toEqual([
        ['agent-1', false],
        ['agent-2', true],
      ]);
      const [, init] = fetchMock.mock.calls.find(([, request]) => request?.method === 'PATCH')!;
      expect(JSON.parse(String(init!.body))).toEqual({ description: 'New description' });

      hold = false;
      resolvePatch!(await serve('/api/agents/agent-1', init));
      await waitFor(() => expect(screen.queryByText('Edit Agent')).not.toBeInTheDocument());
      expect(owners()).toEqual([
        ['agent-1', false],
        ['agent-2', true],
      ]);
    });

    it('keeps a config and model that changed elsewhere', async () => {
      const { changeElsewhere, save, agents } = await openEditor({
        agents: [stored],
        configIds: ['config-1', 'config-2'],
      });
      const elsewhere = { providerConfigId: 'config-2', modelOverride: 'model-b' };
      await changeElsewhere('agent-1', elsewhere);
      change(/description/i, 'New description');
      expect(await save()).toEqual({ description: 'New description' });
      expect(agents()[0]).toMatchObject({ ...elsewhere, description: 'New description' });
    });

    it.each<[string, () => void, Record<string, unknown>]>([
      ['name', () => change(/^name/i, 'Renamed'), { name: 'Renamed' }],
      ['cleared description', () => change(/description/i, ' '), { description: null }],
      ['model', () => change(/model override/i, 'model-b'), { modelOverride: 'model-b' }],
      [
        'model set to Default',
        () => change(/model override/i, '__default_model_override__'),
        { modelOverride: null },
      ],
      ['effort', () => change(/effort override/i, 'high'), { effortOverride: 'high' }],
      [
        'effort set to Default',
        () => change(/effort override/i, '__default_effort_override__'),
        { effortOverride: null },
      ],
      [
        'Project Owner turned on',
        () => fireEvent.click(screen.getByRole('checkbox', { name: /project owner/i })),
        { isProjectOwner: true },
      ],
      [
        'provider config, with its profile, model and effort',
        () => change(/provider configuration/i, 'config-2'),
        {
          profileId: 'profile-1',
          providerConfigId: 'config-2',
          modelOverride: null,
          effortOverride: 'low',
        },
      ],
      ['nothing', () => undefined, {}],
    ])('sends: %s', async (_name, edit, body) => {
      const { save } = await openEditor({ agents: [stored], configIds: ['config-1', 'config-2'] });
      edit();
      expect(await save()).toEqual(body);
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Agent updated' }));
    });

    const configIds = ['config-1', 'config-2', 'config-3', 'config-other'];
    const userEdits = [
      ['model', /model override/i, 'model-b', { modelOverride: 'model-b' }],
      ['effort', /effort override/i, 'high', { effortOverride: 'high' }],
    ] as const;

    it.each(userEdits)(
      'keeps a same-provider config that changed elsewhere and saves the %s',
      async (_field, label, value, body) => {
        const { changeElsewhere, save, agents } = await openEditor({ agents: [stored], configIds });
        await changeElsewhere('agent-1', { providerConfigId: 'config-2' });
        change(label, value);
        expect(await save()).toEqual(body);
        expect(agents()[0]).toMatchObject({ providerConfigId: 'config-2', ...body });
      },
    );

    it.each(userEdits)(
      'refuses the %s when the config changed to another provider, and saves it after a reopen',
      async (_field, label, value, body) => {
        const { changeElsewhere, refusedSave, save, agents } = await openEditor({
          agents: [stored],
          configIds,
        });
        await changeElsewhere('agent-1', { providerConfigId: 'config-other' });
        change(label, value);
        change(/description/i, 'New description');
        await refusedSave();
        expect(screen.getByLabelText(label)).toHaveValue(value);
        expect(screen.getByLabelText(/description/i)).toHaveValue('New description');
        await waitFor(() =>
          expect(agents()[0]).toMatchObject({
            providerConfigId: 'config-other',
            description: 'Stored description',
          }),
        );

        fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
        fireEvent.click(
          within(screen.getByTestId('agent-card-agent-1')).getByRole('button', { name: /edit/i }),
        );
        await waitFor(() =>
          expect(screen.getByLabelText(/provider configuration/i)).toHaveValue('config-other'),
        );
        await screen.findByLabelText(label);
        await screen.findByRole('option', { name: value });
        change(label, value);
        expect(await save()).toEqual(body);
      },
    );

    it.each(
      userEdits.flatMap(([field, label, value]) => [
        [field, 'no override', label, value, { ...stored, modelOverride: null }] as const,
        [field, 'a stored model', label, value, stored] as const,
      ]),
    )(
      'refuses the %s when the provider of the same config changed, with %s',
      async (_field, _case, label, value, agent) => {
        const { fetchMock, refusedSave } = await openEditor({ agents: [agent], configIds });
        // The config keeps its ID and moves to another provider. The agent row does not change.
        const serve = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input, init) => {
          const response = await serve(input, init);
          if (!String(input).endsWith('/provider-configs')) return response;
          const configs = (await response.json()) as Array<{ id: string; providerId: string }>;
          return {
            ok: true,
            json: async () =>
              configs.map((config) =>
                config.id === 'config-1' ? { ...config, providerId: 'provider-2' } : config,
              ),
          } as Response;
        });
        change(label, value);
        await refusedSave();
        expect(screen.getByLabelText(label)).toHaveValue(value);
      },
    );

    it('refuses a config pick when the config changed elsewhere', async () => {
      const { changeElsewhere, refusedSave } = await openEditor({ agents: [stored], configIds });
      await changeElsewhere('agent-1', { providerConfigId: 'config-2' });
      change(/provider configuration/i, 'config-3');
      await refusedSave();
    });

    it('refuses an effort that lost its model elsewhere', async () => {
      const { changeElsewhere, refusedSave } = await openEditor({
        agents: [stored],
        configIds,
        modelRequiredProviders: ['provider-1'],
      });
      await changeElsewhere('agent-1', { modelOverride: null });
      change(/effort override/i, 'high');
      await refusedSave();
    });

    it('saves nothing when the current agent cannot be read', async () => {
      const { fetchMock, refusedSave } = await openEditor({ agents: [stored], configIds });
      const serve = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        String(input) === '/api/agents/agent-1' && !init?.method
          ? ({ ok: false, status: 500, json: async () => ({}) } as Response)
          : serve(input, init),
      );
      change(/model override/i, 'model-b');
      await refusedSave(/could not check/i);
      expect(screen.getByLabelText(/model override/i)).toHaveValue('model-b');
    });

    it('reads the agent only for a config, model or effort change', async () => {
      const { fetchMock, save } = await openEditor({ agents: [stored], configIds });
      change(/description/i, 'New description');
      await save();
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) => String(url) === '/api/agents/agent-1' && !init?.method,
        ),
      ).toEqual([]);
    });

    it('sends: Project Owner turned off', async () => {
      const { save, agents } = await openEditor({ agents: [{ ...stored, isProjectOwner: true }] });
      fireEvent.click(screen.getByRole('checkbox', { name: /project owner/i }));
      expect(await save()).toEqual({ isProjectOwner: false });
      expect(agents()[0]!.isProjectOwner).toBe(false);
    });
  });

  it('emits events:subscribe immediately when socket is already connected', async () => {
    mockSocket.connected = true;
    const fetchMock = buildFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent One');

    expect(mockSocketEmit).toHaveBeenCalledWith('events:subscribe');

    queryClient.clear();
  });

  it('invalidates agents query on matching agent.created event', async () => {
    const fetchMock = buildFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent One');

    act(() => {
      capturedSocketHandlers.message?.({
        topic: 'events/logs',
        type: 'event_created',
        payload: {
          name: 'agent.created',
          payload: { projectId: 'project-1', agentId: 'agent-new', agentName: 'New Agent' },
        },
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: agentQueryKeys.project('project-1') }),
    );

    invalidateSpy.mockRestore();
    queryClient.clear();
  });

  it('does NOT invalidate agents query on cross-project or unrelated events', async () => {
    const fetchMock = buildFetchMock();
    global.fetch = fetchMock as unknown as typeof fetch;

    const { Wrapper, queryClient } = createWrapper();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    render(<AgentsPage />, { wrapper: Wrapper });

    await screen.findByText('Agent One');
    invalidateSpy.mockClear();

    // Cross-project agent.created
    act(() => {
      capturedSocketHandlers.message?.({
        topic: 'events/logs',
        type: 'event_created',
        payload: {
          name: 'agent.created',
          payload: { projectId: 'other-project', agentId: 'agent-x', agentName: 'X' },
        },
      });
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Different event name
    act(() => {
      capturedSocketHandlers.message?.({
        topic: 'events/logs',
        type: 'event_created',
        payload: {
          name: 'epic.created',
          payload: { projectId: 'project-1' },
        },
      });
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Wrong type
    act(() => {
      capturedSocketHandlers.message?.({
        topic: 'events/logs',
        type: 'handler_recorded',
        payload: {
          name: 'agent.created',
          payload: { projectId: 'project-1' },
        },
      });
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    invalidateSpy.mockRestore();
    queryClient.clear();
  });
});
