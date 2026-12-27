import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AgentFormDialog } from './AgentFormDialog';
import type { AgentFormDialogProps, AgentProfile, Provider } from './AgentFormDialog';

const baseProfile: AgentProfile = {
  id: 'profile-1',
  name: 'Default Profile',
  providerId: 'provider-1',
  provider: { id: 'provider-1', name: 'claude' },
};

const secondProfile: AgentProfile = {
  id: 'profile-2',
  name: 'Second Profile',
  providerId: 'provider-1',
  provider: { id: 'provider-1', name: 'claude' },
};

const providersById = new Map<string, Provider>([
  ['provider-1', { id: 'provider-1', name: 'claude' }],
]);

const existingAgents = [
  { id: 'agent-1', name: 'Agent One' },
  { id: 'agent-2', name: 'Agent Two' },
];

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { Wrapper, queryClient };
}

function buildProps(overrides?: Partial<AgentFormDialogProps>): AgentFormDialogProps {
  return {
    mode: 'create',
    open: true,
    onOpenChange: jest.fn(),
    onSubmit: jest.fn(),
    isSubmitting: false,
    profiles: [baseProfile, secondProfile],
    providers: providersById,
    existingAgents,
    ...overrides,
  };
}

interface ProviderConfigFixture {
  id: string;
  profileId: string;
  providerId: string;
  name: string;
  options: string | null;
  env: Record<string, string> | null;
  model?: string | null;
  effort?: string | null;
}

function setupFetchMock(
  configs: ProviderConfigFixture[] = [
    {
      id: 'config-1',
      profileId: 'profile-1',
      providerId: 'provider-1',
      name: 'default',
      options: null,
      env: null,
    },
  ],
  modelsByProviderId: Record<string, Array<{ id: string; name: string }>> = {},
  effortsByProviderId: Record<
    string,
    { efforts: Array<{ name: string }>; supportsEffort: boolean; requiresModelForEffort: boolean }
  > = {},
) {
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.match(/\/api\/profiles\/[^/]+\/provider-configs/)) {
      return { ok: true, json: async () => configs } as Response;
    }
    const providerModelsMatch = url.match(/\/api\/providers\/([^/]+)\/models/);
    if (providerModelsMatch) {
      const providerId = providerModelsMatch[1];
      return {
        ok: true,
        json: async () => modelsByProviderId[providerId] ?? [],
      } as Response;
    }
    const providerEffortsMatch = url.match(/\/api\/providers\/([^/]+)\/efforts/);
    if (providerEffortsMatch) {
      const providerId = providerEffortsMatch[1];
      return {
        ok: true,
        json: async () => {
          const catalog = effortsByProviderId[providerId] ?? {
            efforts: [],
            supportsEffort: false,
            requiresModelForEffort: false,
          };
          return {
            ...catalog,
            efforts: catalog.efforts.map((effort, index) => ({
              id: `effort-${index}`,
              providerId,
              position: index,
              createdAt: '2026-10-08T00:00:00.000Z',
              updatedAt: '2026-10-08T00:00:00.000Z',
              ...effort,
            })),
          };
        },
      } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('AgentFormDialog', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  // ---- Create mode ----

  it('shows create title, submit action and project name', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps({ projectName: 'My Project' })} />, {
      wrapper: Wrapper,
    });
    {
      expect(screen.getByText(/create a new agent for My Project/i)).toBeInTheDocument();
    }
    {
      expect(screen.getByText('Create Agent')).toBeInTheDocument();
    }
    {
      expect(screen.getByRole('button', { name: /^create$/i })).toBeInTheDocument();
    }
  });

  it('calls onSubmit with trimmed form data on create submit', async () => {
    const user = userEvent.setup();
    setupFetchMock();
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();

    render(<AgentFormDialog {...buildProps({ onSubmit })} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText('Name *'), 'New Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');

    // Wait for provider configs to load and auto-select
    await waitFor(() => {
      expect(screen.getByLabelText(/provider configuration/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^create$/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'New Agent',
        profileId: 'profile-1',
        description: null,
        modelOverride: null,
      }),
    );
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('isProjectOwner');
  });

  // ---- Edit mode ----

  it('exposes the project owner checkbox only in edit mode with replacement guidance', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    const { rerender } = render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    expect(screen.queryByRole('checkbox', { name: /project owner/i })).not.toBeInTheDocument();

    rerender(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: '',
            modelOverride: null,
            effortOverride: null,
            isProjectOwner: false,
          },
          editAgentId: 'agent-1',
        })}
      />,
    );

    expect(screen.getByRole('checkbox', { name: /project owner/i })).toBeInTheDocument();
    expect(
      screen.getByText('Selecting this checkbox replaces the current project owner.'),
    ).toBeInTheDocument();
  });

  it('initializes the project owner checkbox from the edit agent value', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: '',
            modelOverride: null,
            effortOverride: null,
            isProjectOwner: true,
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    expect(screen.getByRole('checkbox', { name: /project owner/i })).toBeChecked();
  });

  it.each([true, false])(
    'submits an explicit isProjectOwner=%s value in edit mode',
    async (isProjectOwner) => {
      setupFetchMock();
      const onSubmit = jest.fn();
      const user = userEvent.setup();
      const { Wrapper } = createWrapper();
      render(
        <AgentFormDialog
          {...buildProps({
            mode: 'edit',
            initialValues: {
              name: 'Agent One',
              profileId: 'profile-1',
              providerConfigId: 'config-1',
              description: '',
              modelOverride: null,
              effortOverride: null,
              isProjectOwner,
            },
            editAgentId: 'agent-1',
            onSubmit,
          })}
        />,
        { wrapper: Wrapper },
      );

      await user.click(screen.getByRole('button', { name: /save changes/i }));

      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ isProjectOwner }));
    },
  );

  it('shows edit title, submit action and populated fields', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: 'Test desc',
            modelOverride: null,
            effortOverride: null,
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );
    {
      expect(screen.getByLabelText('Name *')).toHaveValue('Agent One');
      expect(screen.getByLabelText(/description/i)).toHaveValue('Test desc');
    }
    {
      expect(screen.getByText('Edit Agent')).toBeInTheDocument();
    }
    {
      expect(screen.getByRole('button', { name: /save changes/i })).toBeInTheDocument();
    }
  });

  it('shows "Saving…" spinner in edit mode when isSubmitting', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          isSubmitting: true,
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: '',
            modelOverride: null,
            effortOverride: null,
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    expect(screen.getByText('Saving…')).toBeInTheDocument();
  });

  // ---- Profile fallback ----

  it('shows fallback profile option in edit mode when profile not in available list', () => {
    setupFetchMock();
    const missingProfile: AgentProfile = {
      id: 'profile-deleted',
      name: 'Deleted Profile',
      providerId: 'provider-1',
      provider: { id: 'provider-1', name: 'claude' },
    };
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-deleted',
            providerConfigId: '',
            description: '',
            modelOverride: null,
            effortOverride: null,
          },
          initialProfile: missingProfile,
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    const profileSelect = screen.getByLabelText('Profile *');
    const options = Array.from(profileSelect.querySelectorAll('option'));
    const fallbackOption = options.find((opt) => opt.value === 'profile-deleted');
    expect(fallbackOption).toBeDefined();
    expect(fallbackOption?.textContent).toContain('Deleted Profile');
  });

  // ---- Config loading guards ----

  it('disables submit when profile has no provider configs', async () => {
    setupFetchMock([]);
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Name *'), 'New Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');

    await waitFor(() => {
      expect(screen.getByText('No provider configurations')).toBeInTheDocument();
    });

    // The Create button should be disabled
    expect(screen.getByRole('button', { name: /^create$/i })).toBeDisabled();
  });

  // ---- Duplicate name check ----

  it('shows duplicate name error and disables submit', async () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Name *'), 'Agent One');

    await waitFor(() => {
      expect(
        screen.getByText('An agent with this name already exists in this project.'),
      ).toBeInTheDocument();
    });
  });

  it('allows same name in edit mode for the agent being edited', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: '',
            modelOverride: null,
            effortOverride: null,
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    // Should NOT show duplicate error for the agent's own name
    expect(
      screen.queryByText('An agent with this name already exists in this project.'),
    ).not.toBeInTheDocument();
  });

  // ---- Avatar preview ----

  it('shows avatar preview that updates with debounced input', async () => {
    jest.useFakeTimers();
    setupFetchMock();
    const { Wrapper } = createWrapper();

    try {
      render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

      expect(screen.getByTestId('agent-preview-create-label')).toHaveTextContent('Avatar preview');

      const nameInput = screen.getByLabelText('Name *');
      await act(async () => {
        nameInput.focus();
        // Simulate typing by setting value and triggering change
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
          nameInput,
          'Ada Lovelace',
        );
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
      });

      await act(async () => {
        jest.advanceTimersByTime(300);
      });

      await waitFor(() => {
        expect(screen.getByTestId('agent-preview-create-label')).toHaveTextContent('Ada Lovelace');
      });
    } finally {
      jest.useRealTimers();
    }
  });

  // ---- Model override ----

  it('shows model override selector when selected provider config has models', async () => {
    const user = userEvent.setup();
    setupFetchMock(undefined, {
      'provider-1': [{ id: 'model-1', name: 'anthropic/claude-3-7-sonnet' }],
    });
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText('Name *'), 'Model Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');

    await waitFor(() => {
      expect(screen.getByLabelText('Model Override')).toBeInTheDocument();
    });

    expect(screen.getByRole('option', { name: 'claude-3-7-sonnet' })).toBeInTheDocument();
  });

  it('hides model override selector when selected provider has no models', async () => {
    const user = userEvent.setup();
    setupFetchMock(undefined, { 'provider-1': [] });
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText('Name *'), 'No Model Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');

    await waitFor(() => {
      expect(screen.getByLabelText(/provider configuration/i)).toBeInTheDocument();
    });

    expect(screen.queryByLabelText('Model Override')).not.toBeInTheDocument();
  });

  it('resets model override to default when provider config changes', async () => {
    const user = userEvent.setup();
    setupFetchMock(
      [
        {
          id: 'config-1',
          profileId: 'profile-1',
          providerId: 'provider-1',
          name: 'Config One',
          options: null,
          env: null,
        },
        {
          id: 'config-2',
          profileId: 'profile-1',
          providerId: 'provider-2',
          name: 'Config Two',
          options: null,
          env: null,
        },
      ],
      {
        'provider-1': [{ id: 'model-1', name: 'openai/gpt-4.1' }],
        'provider-2': [{ id: 'model-2', name: 'anthropic/claude-3-7-sonnet' }],
      },
    );
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText('Name *'), 'Switch Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');
    await user.selectOptions(screen.getByLabelText(/provider configuration/i), 'config-1');

    await waitFor(() => {
      expect(screen.getByLabelText('Model Override')).toBeInTheDocument();
    });

    await user.selectOptions(screen.getByLabelText('Model Override'), 'openai/gpt-4.1');
    await user.selectOptions(screen.getByLabelText(/provider configuration/i), 'config-2');

    await waitFor(() => {
      expect((screen.getByLabelText('Model Override') as HTMLSelectElement).value).toBe(
        '__default_model_override__',
      );
    });
  });

  it('submits selected model override', async () => {
    const user = userEvent.setup();
    setupFetchMock(undefined, {
      'provider-1': [{ id: 'model-1', name: 'anthropic/claude-3-7-sonnet' }],
    });
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps({ onSubmit })} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText('Name *'), 'Override Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');
    await waitFor(() => {
      expect(screen.getByLabelText('Model Override')).toBeInTheDocument();
    });

    await user.selectOptions(
      screen.getByLabelText('Model Override'),
      'anthropic/claude-3-7-sonnet',
    );
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        modelOverride: 'anthropic/claude-3-7-sonnet',
      }),
    );
  });

  it('prepopulates model override in edit mode', async () => {
    setupFetchMock(undefined, {
      'provider-1': [{ id: 'model-1', name: 'anthropic/claude-3-7-sonnet' }],
    });
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: 'Test desc',
            modelOverride: 'anthropic/claude-3-7-sonnet',
            effortOverride: null,
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    await waitFor(() => {
      expect((screen.getByLabelText('Model Override') as HTMLSelectElement).value).toBe(
        'anthropic/claude-3-7-sonnet',
      );
    });
  });

  it('keeps configured overrides whose catalog rows differ only in case, and saves them unchanged', async () => {
    const user = userEvent.setup();
    setupFetchMock(
      undefined,
      { 'provider-1': [{ id: 'model-1', name: 'SONNET-4' }] },
      {
        'provider-1': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort: false,
        },
      },
    );
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          onSubmit,
          initialValues: {
            name: 'Agent One',
            profileId: 'profile-1',
            providerConfigId: 'config-1',
            description: '',
            modelOverride: 'sonnet-4',
            effortOverride: 'High',
          },
          editAgentId: 'agent-1',
        })}
      />,
      { wrapper: Wrapper },
    );

    const modelSelect = (await screen.findByLabelText('Model Override')) as HTMLSelectElement;
    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    await waitFor(() => {
      expect(modelSelect.selectedOptions[0]?.textContent).toBe('SONNET-4');
      expect(effortSelect.selectedOptions[0]?.textContent).toBe('high');
    });
    expect(modelSelect.value).toBe('sonnet-4');
    expect(effortSelect.value).toBe('High');

    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: 'sonnet-4', effortOverride: 'High' }),
    );
  });

  // ---- Cancel ----

  it('calls onOpenChange(false) when Cancel is clicked', async () => {
    setupFetchMock();
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    const { Wrapper } = createWrapper();

    render(<AgentFormDialog {...buildProps({ onOpenChange })} />, { wrapper: Wrapper });

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // ---- Profiles empty state ----

  it('shows message when no profiles are available', () => {
    setupFetchMock();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps({ profiles: [] })} />, { wrapper: Wrapper });

    expect(screen.getByText('No profiles available. Create a profile first.')).toBeInTheDocument();
  });

  // ---- Effort override state matrix (parity with model) ----

  async function selectProfileAndConfig(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText('Name *'), 'Effort Agent');
    await user.selectOptions(screen.getByLabelText('Profile *'), 'profile-1');
    await waitFor(() => {
      expect(screen.getByLabelText(/provider configuration/i)).toBeInTheDocument();
    });
  }

  it('hides the effort selector when supportsEffort is false', async () => {
    // Default mock returns supportsEffort:false for efforts
    setupFetchMock();
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    expect(screen.queryByLabelText('Effort override')).not.toBeInTheDocument();
  });

  it('shows an enabled effort selector when supported with a non-empty catalog', async () => {
    setupFetchMock(
      undefined,
      { 'provider-1': [{ id: 'm1', name: 'opus' }] },
      {
        'provider-1': {
          efforts: [{ name: 'high' }, { name: 'low' }],
          supportsEffort: true,
          requiresModelForEffort: false,
        },
      },
    );
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    // Wait for catalog options to populate
    await waitFor(() => {
      expect([...effortSelect.options].map((o) => o.value)).toEqual(
        expect.arrayContaining(['high', 'low']),
      );
    });
    expect(effortSelect).not.toBeDisabled();
    expect(effortSelect.options).toHaveLength(3); // Default + high + low
    expect(screen.queryByText('No effort levels configured')).not.toBeInTheDocument();
    expect(screen.queryByText('Select a model first')).not.toBeInTheDocument();
  });

  it('disables the effort selector with hint when supported but catalog empty', async () => {
    setupFetchMock(undefined, undefined, {
      'provider-1': { efforts: [], supportsEffort: true, requiresModelForEffort: false },
    });
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    expect(effortSelect).toBeDisabled();
    expect(screen.getByText('No effort levels configured')).toBeInTheDocument();
  });

  it('disables the effort selector with "Select a model first" when requiresModelForEffort and no resolvable model', async () => {
    setupFetchMock(
      [
        {
          id: 'config-1',
          profileId: 'profile-1',
          providerId: 'provider-1',
          name: 'default',
          options: null,
          env: null,
          model: null,
          effort: null,
        },
      ],
      undefined,
      {
        'provider-1': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort: true,
        },
      },
    );
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    expect(effortSelect).toBeDisabled();
    expect(screen.getByText('Select a model first')).toBeInTheDocument();
  });

  it('enables the effort selector when requiresModelForEffort but the config carries a structured model', async () => {
    setupFetchMock(
      [
        {
          id: 'config-1',
          profileId: 'profile-1',
          providerId: 'provider-1',
          name: 'default',
          options: null,
          env: null,
          model: 'opus',
          effort: null,
        },
      ],
      undefined,
      {
        'provider-1': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort: true,
        },
      },
    );
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    expect(effortSelect).not.toBeDisabled();
    expect(screen.queryByText('Select a model first')).not.toBeInTheDocument();
  });

  it('enables the effort selector when requiresModelForEffort and the raw options carry --model', async () => {
    setupFetchMock(
      [
        {
          id: 'config-1',
          profileId: 'profile-1',
          providerId: 'provider-1',
          name: 'default',
          options: '--model zed/sonnet',
          env: null,
          model: null,
          effort: null,
        },
      ],
      undefined,
      {
        'provider-1': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort: true,
        },
      },
    );
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps()} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    expect(effortSelect).not.toBeDisabled();
    expect(screen.queryByText('Select a model first')).not.toBeInTheDocument();
  });

  it('clears the effort override when Model -> Default leaves no model', async () => {
    setupFetchMock(
      [
        {
          id: 'config-1',
          profileId: 'profile-1',
          providerId: 'provider-1',
          name: 'default',
          options: null,
          env: null,
          model: null,
          effort: null,
        },
      ],
      { 'provider-1': [{ id: 'm1', name: 'zed/sonnet' }] },
      {
        'provider-1': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort: true,
        },
      },
    );
    const onSubmit = jest.fn();
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps({ onSubmit })} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);
    const modelSelect = (await screen.findByLabelText('Model Override')) as HTMLSelectElement;
    await waitFor(() =>
      expect([...modelSelect.options].map((o) => o.value)).toContain('zed/sonnet'),
    );
    await user.selectOptions(modelSelect, 'zed/sonnet');
    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    await waitFor(() => expect(effortSelect).not.toBeDisabled());
    await waitFor(() => expect([...effortSelect.options].map((o) => o.value)).toContain('high'));
    await user.selectOptions(effortSelect, 'high');

    await user.selectOptions(modelSelect, modelSelect.options[0]);

    expect(effortSelect).toBeDisabled();
    expect(effortSelect.value).toBe('__default_effort_override__');
    await user.click(screen.getByRole('button', { name: /^create$/i }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: null, effortOverride: null }),
    );
  });

  it('persists effortOverride on create and clears to null via "Default"', async () => {
    setupFetchMock(
      undefined,
      { 'provider-1': [{ id: 'm1', name: 'opus' }] },
      {
        'provider-1': {
          efforts: [{ name: 'high' }, { name: 'low' }],
          supportsEffort: true,
          requiresModelForEffort: false,
        },
      },
    );
    const onSubmit = jest.fn();
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    render(<AgentFormDialog {...buildProps({ onSubmit })} />, { wrapper: Wrapper });

    await selectProfileAndConfig(user);

    const effortSelect = (await screen.findByLabelText('Effort override')) as HTMLSelectElement;
    // Wait for the catalog to populate before interacting
    await waitFor(() => {
      expect([...effortSelect.options].map((o) => o.value)).toEqual(
        expect.arrayContaining(['high']),
      );
    });
    await user.selectOptions(effortSelect, 'high');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ effortOverride: 'high' }));

    // "Default" (first option) clears to null
    await user.selectOptions(effortSelect, effortSelect.options[0]);
    await user.click(screen.getByRole('button', { name: /^create$/i }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ effortOverride: null }));
  });

  // ---- Keeping typed edits ----

  const storedValues = () => ({
    name: 'Agent One',
    profileId: 'profile-1',
    providerConfigId: 'config-1',
    description: '',
    modelOverride: null,
    effortOverride: null,
  });

  it('keeps typed edits across parent renders and reseeds for another agent', async () => {
    setupFetchMock();
    const user = userEvent.setup();
    const { Wrapper } = createWrapper();
    const props = () =>
      buildProps({ mode: 'edit', initialValues: storedValues(), editAgentId: 'agent-1' });
    const { rerender } = render(<AgentFormDialog {...props()} />, { wrapper: Wrapper });

    await user.type(screen.getByLabelText(/description/i), 'typed');
    // A presence update or a refused save renders the parent with an equal, new object.
    rerender(<AgentFormDialog {...props()} />);
    expect(screen.getByLabelText(/description/i)).toHaveValue('typed');

    rerender(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: { ...storedValues(), name: 'Agent Two', description: 'stored two' },
          editAgentId: 'agent-2',
        })}
      />,
    );
    expect(screen.getByLabelText('Name *')).toHaveValue('Agent Two');
    expect(screen.getByLabelText(/description/i)).toHaveValue('stored two');
  });

  const config = (id: string, model: string | null) => ({
    id,
    profileId: 'profile-1',
    providerId: 'provider-1',
    name: id,
    options: null,
    env: null,
    model,
  });
  const effortCatalog = (requiresModelForEffort: boolean) => ({
    'provider-1': { efforts: [{ name: 'high' }], supportsEffort: true, requiresModelForEffort },
  });

  it.each([
    ['clears the effort when the picked OpenCode config has no model', true, null],
    ['keeps the effort when the picked provider lists it too', false, 'high'],
  ])('%s', async (_case, requiresModelForEffort, savedEffort) => {
    setupFetchMock(
      [config('config-1', null), { ...config('config-2', null), providerId: 'provider-2' }],
      { 'provider-1': [{ id: 'm1', name: 'sonnet-4' }] },
      {
        ...effortCatalog(false),
        'provider-2': {
          efforts: [{ name: 'high' }],
          supportsEffort: true,
          requiresModelForEffort,
        },
      },
    );
    const user = userEvent.setup();
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: { ...storedValues(), modelOverride: 'sonnet-4', effortOverride: 'high' },
          editAgentId: 'agent-1',
          onSubmit,
        })}
      />,
      { wrapper: Wrapper },
    );
    await screen.findByRole('option', { name: /^config-2/ });

    await user.selectOptions(screen.getByLabelText(/provider configuration/i), 'config-2');
    // The second provider's catalog has arrived once its effort select shows.
    await screen.findByLabelText('Effort override');
    if (requiresModelForEffort) await screen.findByText('Select a model first');
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: null, effortOverride: savedEffort }),
    );
  });

  it.each([
    ['no model is stored', null],
    ['the stored model left the catalog', 'retired-model'],
  ])('does not save an effort that needs a model when %s', async (_case, modelOverride) => {
    setupFetchMock(
      [config('config-1', null)],
      { 'provider-1': [{ id: 'm1', name: 'sonnet-4' }] },
      effortCatalog(true),
    );
    const user = userEvent.setup();
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: { ...storedValues(), modelOverride, effortOverride: 'high' },
          editAgentId: 'agent-1',
          onSubmit,
        })}
      />,
      { wrapper: Wrapper },
    );
    await screen.findByText('Select a model first');
    await screen.findByRole('option', { name: 'sonnet-4' });

    await waitFor(() =>
      expect(screen.getByLabelText('Effort override')).toHaveDisplayValue('Default'),
    );
    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ modelOverride: null, effortOverride: null }),
    );
  });

  it('keeps the stored model override on save when the model list read fails', async () => {
    const answer = setupFetchMock([config('config-1', null)]);
    global.fetch = jest.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/models')
        ? ({ ok: false, status: 500, json: async () => ({}) } as Response)
        : answer(input),
    ) as unknown as typeof fetch;
    const user = userEvent.setup();
    const onSubmit = jest.fn();
    const { Wrapper } = createWrapper();
    render(
      <AgentFormDialog
        {...buildProps({
          mode: 'edit',
          initialValues: { ...storedValues(), modelOverride: 'sonnet-4' },
          editAgentId: 'agent-1',
          onSubmit,
        })}
      />,
      { wrapper: Wrapper },
    );
    await screen.findByText(/could not load the model list/i);

    await user.click(screen.getByRole('button', { name: /save changes/i }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ modelOverride: 'sonnet-4' }));
  });
});
