import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CloudPage } from './CloudPage';

jest.mock('@/ui/hooks/useCloudConnection', () => ({
  useCloudConnection: () => ({
    status: { connected: false, identityServiceUrl: 'http://localhost:3002' },
    isLoading: false,
    disconnect: jest.fn(),
  }),
}));

jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    projects: [],
    projectsLoading: false,
  }),
}));

// Mock section components
jest.mock('./cloud/AccountSection', () => ({
  AccountSection: () => <div data-testid="account-section">Account</div>,
}));

jest.mock('./cloud/RemoteVmSection', () => ({
  RemoteVmSection: () => <div data-testid="remote-vm-section">Remote VM</div>,
}));

function CurrentSearch() {
  return <output data-testid="search">{useLocation().search}</output>;
}

function renderCloudPage(initialPath = '/cloud') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <CloudPage />
        <CurrentSearch />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('CloudPage', () => {
  it.each([
    { section: 'account', tab: 'Account', testId: 'account-section' },
    { section: 'notifications', tab: 'Notifications', testId: null },
    { section: 'remote-vm', tab: 'Remote VMs', testId: 'remote-vm-section' },
  ])('renders the active $section section', ({ section, tab, testId }) => {
    renderCloudPage(`/cloud?section=${section}`);
    const navigation = screen.getByRole('navigation', { name: 'Cloud navigation' });
    expect(navigation).not.toHaveTextContent('Cloud');
    const activeTab = screen.getByRole('tab', { name: tab, selected: true });
    const panel = screen.getByRole('tabpanel', { name: tab });
    expect(activeTab).toHaveAttribute('aria-controls', panel.id);
    if (testId) expect(screen.getByTestId(testId)).toBeInTheDocument();
    if (section === 'account')
      expect(screen.getByRole('tab', { name: 'Notifications' })).toHaveAttribute(
        'aria-selected',
        'false',
      );
    else {
      expect(screen.getByRole('tab', { name: 'Account' })).toHaveAttribute(
        'aria-selected',
        'false',
      );
      expect(screen.queryByTestId('account-section')).not.toBeInTheDocument();
    }
    if (section === 'notifications')
      expect(
        screen.getByText(/Sign in to DevChain Cloud to manage notifications/i),
      ).toBeInTheDocument();
  });

  it('sidebar tabs are keyboard reachable and activate on Enter', async () => {
    renderCloudPage();
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole('tab', { name: 'Account' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('tab', { name: 'Remote VMs' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('tab', { name: 'Notifications' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('search')).toHaveTextContent('?section=notifications');
    expect(screen.getByRole('tabpanel', { name: 'Notifications' })).toBeInTheDocument();
  });

  it('switches to Remote VMs without losing the requested VM tab', async () => {
    renderCloudPage('/cloud?tab=logins');
    await userEvent.click(screen.getByRole('tab', { name: 'Remote VMs' }));
    expect(screen.getByTestId('search')).toHaveTextContent('?tab=logins&section=remote-vm');
    expect(screen.getByTestId('remote-vm-section')).toBeInTheDocument();
  });

  it('returns to Account from disconnected Notifications', async () => {
    renderCloudPage('/cloud?section=notifications');
    await userEvent.click(screen.getByRole('button', { name: /Go to Account/i }));
    expect(screen.getByTestId('search')).toHaveTextContent('?section=account');
    expect(screen.getByTestId('account-section')).toBeInTheDocument();
  });
});
