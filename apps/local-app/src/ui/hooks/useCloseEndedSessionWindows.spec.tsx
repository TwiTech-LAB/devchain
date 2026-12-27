import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TERMINAL_SESSIONS_QUERY_KEY } from '../components/terminal-dock/TerminalDock';
import { TerminalWindowsProvider, useTerminalWindows } from '../terminal-windows';
import { useCloseEndedSessionWindows } from './useCloseEndedSessionWindows';

// `Layout` drops all windows on a project switch, so its spec cannot show that the list of the new
// project decides nothing. Here the windows outlive the switch.
it('judges the windows of a project only by the list of that project', async () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TerminalWindowsProvider>{children}</TerminalWindowsProvider>
    </QueryClientProvider>
  );
  const { result, rerender } = renderHook(
    ({ projectId }) => {
      useCloseEndedSessionWindows(projectId);
      return useTerminalWindows();
    },
    { wrapper, initialProps: { projectId: 'project-a' } },
  );
  const read = (projectId: string, running: string[]) =>
    act(async () => {
      await client.fetchQuery({
        queryKey: [...TERMINAL_SESSIONS_QUERY_KEY, projectId],
        queryFn: async () => running.map((id) => ({ id })),
        staleTime: 0,
      });
    });
  const openIds = () => result.current.windows.map(({ id }) => id);
  for (const id of ['live', 'ended']) {
    act(() =>
      result.current.openWindow({
        id,
        sessionId: id,
        projectId: 'project-a',
        title: id,
        content: null,
      }),
    );
  }

  rerender({ projectId: 'project-b' });
  await read('project-b', []);
  expect(openIds()).toEqual(['live', 'ended']);

  rerender({ projectId: 'project-a' });
  await read('project-a', ['live']);
  expect(openIds()).toEqual(['live']);
});
