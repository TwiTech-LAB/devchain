import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SkillsPage } from '@/ui/pages/SkillsPage';
import type { ReactElement } from 'react';
import type { SkillListItem } from '@/ui/lib/skills';
import { SkillsListTab } from './SkillsListTab';

const PROJECT_ID = '00000000-0000-0000-0000-0000000000cc';
const fetchMock = jest.fn();
let selectedProjectId: string | undefined;
const fetchSkillsMock = jest.fn();
const disableSkillMock = jest.fn();
const enableSkillMock = jest.fn();
const disableAllSkillsMock = jest.fn();
const enableAllSkillsMock = jest.fn();

jest.mock('@/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({ selectedProjectId, projects: [] }),
}));

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  useFetchFactory: () => fetchMock,
  useHomeFetch: () => fetchMock,
}));

jest.mock('@/ui/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactElement }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactElement }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactElement }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactElement }) => <>{children}</>,
}));

jest.mock('@/ui/lib/skills', () => {
  const actual = jest.requireActual('@/ui/lib/skills');
  return {
    ...actual,
    fetchSkills: (...args: unknown[]) => fetchSkillsMock(...args),
    disableSkill: (...args: unknown[]) => disableSkillMock(...args),
    enableSkill: (...args: unknown[]) => enableSkillMock(...args),
    disableAllSkills: (...args: unknown[]) => disableAllSkillsMock(...args),
    enableAllSkills: (...args: unknown[]) => enableAllSkillsMock(...args),
  };
});

function makeSkill(overrides: Partial<SkillListItem>): SkillListItem {
  return {
    id: 'skill-id',
    slug: 'source/name',
    name: 'name',
    displayName: 'Name',
    description: null,
    shortDescription: null,
    source: 'source',
    category: null,
    status: 'available',
    disabled: false,
    ...overrides,
  } as SkillListItem;
}

function renderTab(content: ReactElement = <SkillsListTab />) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={queryClient}>{content}</QueryClientProvider>);
}

describe('SkillsListTab', () => {
  beforeEach(() => {
    selectedProjectId = PROJECT_ID;
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => (url.startsWith('/api/skills/usage/log') ? { items: [] } : []),
    }));
    fetchSkillsMock.mockReset();
    disableSkillMock.mockReset().mockResolvedValue(undefined);
    enableSkillMock.mockReset().mockResolvedValue(undefined);
    disableAllSkillsMock.mockReset();
    enableAllSkillsMock.mockReset();
  });

  it('locks a DevChain skill on and keeps a devchain-local skill toggleable', async () => {
    fetchSkillsMock.mockResolvedValue([
      // A stale "off" flag still renders on: the lock comes from the source name.
      makeSkill({
        id: 'skill-dc',
        slug: 'devchain/code-simplifier',
        name: 'code-simplifier',
        displayName: 'Code Simplifier',
        source: 'devchain',
        disabled: true,
      }),
      makeSkill({
        id: 'skill-dcl',
        slug: 'devchain-local/helper',
        name: 'helper',
        displayName: 'Helper',
        source: 'devchain-local',
      }),
    ]);

    renderTab();

    const locked = await screen.findByRole('switch', {
      name: 'Skill Code Simplifier is always on',
    });
    expect(locked).toBeChecked();
    expect(locked).toBeDisabled();
    expect(screen.getByText('Built-in DevChain skills are always on')).toBeInTheDocument();
    expect(screen.queryByText('Disabled')).toBeNull();
    fireEvent.click(locked);

    const unlocked = screen.getByRole('switch', { name: 'Enable or disable skill Helper' });
    expect(unlocked).toBeChecked();
    expect(unlocked).toBeEnabled();
    fireEvent.click(unlocked);

    await waitFor(() => {
      expect(disableSkillMock).toHaveBeenCalledWith(fetchMock, PROJECT_ID, 'skill-dcl');
    });
    expect(disableSkillMock).toHaveBeenCalledTimes(1);
    expect(enableSkillMock).not.toHaveBeenCalled();
  });

  it('confirms a project-wide disable even when a standalone search hides every skill', async () => {
    fetchSkillsMock.mockResolvedValue([makeSkill({ id: 'skill-a' })]);
    disableAllSkillsMock.mockResolvedValue({ disabledCount: 1 });

    renderTab();

    await screen.findByRole('switch', { name: 'Enable or disable skill Name' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search skills' }), {
      target: { value: 'absent' },
    });
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Disable All' }));

    expect(
      await screen.findByText(/Built-in DevChain skills\s+stay on\./, { exact: false }),
    ).toBeInTheDocument();
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disable All' }));
    await waitFor(() => expect(disableAllSkillsMock).toHaveBeenCalledWith(fetchMock, PROJECT_ID));
  });

  // Real tabs and popover expose keyboard order and focus across the list's unmount.
  it('tabs from Sources directly to search and resets the list after visiting Stats', async () => {
    const user = userEvent.setup();
    fetchSkillsMock.mockResolvedValue([
      makeSkill({ id: 'alpha', displayName: 'Alpha' }),
      makeSkill({ id: 'beta', displayName: 'Beta' }),
    ]);
    renderTab(<SkillsPage />);
    await screen.findByText('Alpha');
    const sources = screen.getByRole('button', { name: /^Sources/ });
    await user.click(sources);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(sources).toHaveFocus());
    await user.tab();
    const search = screen.getByRole('textbox', { name: 'Search skills' });
    expect(search).toHaveFocus();
    await user.keyboard('beta');
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Skills' }));
    await user.keyboard('{ArrowRight}');
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Stats', selected: true })).toHaveFocus(),
    );
    expect(screen.getByRole('button', { name: /^Sources/ })).toBe(sources);
    expect(screen.queryByRole('textbox', { name: 'Search skills' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync skills now' })).not.toBeInTheDocument();

    await user.keyboard('{ArrowLeft}');
    expect(await screen.findByRole('textbox', { name: 'Search skills' })).toHaveValue('');
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Skills', selected: true })).toHaveFocus();
  });

  it.each(['no project', 'list error'])(
    'keeps Sources usable without list actions on %s',
    async (state) => {
      if (state === 'no project') selectedProjectId = undefined;
      else fetchSkillsMock.mockRejectedValue(new Error('List unavailable'));
      renderTab(<SkillsPage />);
      if (state === 'list error') await screen.findByText('List unavailable');
      expect(screen.queryByRole('textbox', { name: 'Search skills' })).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Disable All|Enable All|Sync skills now/ }),
      ).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /^Sources/ }));
      expect(await screen.findByRole('dialog')).toBeInTheDocument();
    },
  );
});
