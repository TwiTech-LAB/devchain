import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  trackQueries,
  tracksQueryKeys,
  type TrackDetails,
  type TrackMergeResult,
} from '@/ui/lib/tracks';
import { ChatTrackPicker } from './ChatTrackPicker';
import { emptyTrackActions, openTrackActions, selectTrackAction } from './ChatSidebar.test-helpers';

const mockToast = jest.fn();
jest.mock('@/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: mockToast }) }));

const projectId = 'project-1';
const head = 'a'.repeat(40);
const nextHead = 'b'.repeat(40);
const track: TrackDetails = {
  id: 'track-1',
  projectId,
  name: 'Parallel work',
  slug: 'parallel-work',
  branch: 'devchain/parallel-work',
  baseBranch: 'develop',
  baseSha: nextHead,
  status: 'active',
  ownerAgentId: 'owner-copy',
  ownerCopy: { id: 'owner-copy', name: 'Track Owner' },
  agentCount: 2,
  checkoutState: 'clean',
  setupIncomplete: false,
  savedFolders: [],
  checkoutPath: '/worktrees/parallel-work',
  headSha: head,
  ahead: 2,
  behind: 1,
  uncommittedFileCount: 0,
  createdAt: '2026-03-21T12:34:00Z',
  updatedAt: '2026-03-21T12:34:00Z',
};

function json(data: unknown, status = 200): Response {
  return { status, ok: status < 400, json: async () => data } as Response;
}

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
}

function renderStrip(
  respond: (request: Request) => Response | Promise<Response> = () =>
    json({ message: 'Unexpected request' }, 500),
  initial: TrackDetails = track,
) {
  let saved: TrackDetails | null = initial;
  const requests: Request[] = [];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const listKey = tracksQueryKeys.list(projectId);
  queryClient.setQueryData(listKey, [initial]);
  const summaryKey = tracksQueryKeys.epicSummary(projectId);
  queryClient.setQueryData(summaryKey, []);

  global.fetch = jest.fn(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const request = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    requests.push(request);
    if (request.path === '/api/tracks' && request.method === 'GET') {
      return json({ items: saved ? [saved] : [], total: saved ? 1 : 0 });
    }
    return respond(request);
  }) as typeof fetch;

  function View() {
    const fetchFn = useFetchFactory();
    const { data } = useQuery(trackQueries.list(fetchFn, projectId));
    const selected = data?.[0];
    return selected ? (
      <ChatTrackPicker
        {...emptyTrackActions()}
        tracks={data}
        trackId={selected.id}
        tracksError={false}
        onSelect={jest.fn()}
        onCreate={jest.fn()}
      />
    ) : null;
  }

  render(
    <QueryClientProvider client={queryClient}>
      <View />
    </QueryClientProvider>,
  );
  return {
    requests,
    summaryInvalidated: () => queryClient.getQueryState(summaryKey)?.isInvalidated,
    refresh: () => queryClient.invalidateQueries({ queryKey: listKey }),
    setTrack: (next: TrackDetails | null) => {
      saved = next;
    },
  };
}

function openMerge() {
  selectTrackAction('Merge into develop…');
  return screen.getByRole('dialog', { name: 'Merge into develop' });
}

function clickMerge() {
  const dialog = openMerge();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into develop' }));
}

function openRemove() {
  selectTrackAction('Remove track…');
  return screen.getByRole('dialog', { name: 'Remove Parallel work?' });
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  mockToast.mockClear();
});

describe('Main Git counts', () => {
  function renderMain(files = 1) {
    const client = new QueryClient();
    const status = {
      branch: null,
      comparisonBranch: null,
      ahead: null,
      behind: null,
      uncommittedFileCount: files,
    };
    const read = jest
      .fn()
      .mockImplementation(() => Promise.resolve(json({ status: { ...status } })));
    global.fetch = read;
    const picker = (id: string | null) => (
      <QueryClientProvider client={client}>
        <ChatTrackPicker
          {...emptyTrackActions()}
          mainProjectId={id}
          trackId={id ? 'main' : track.id}
          tracksError={false}
          onCreate={jest.fn()}
          onSelect={jest.fn()}
        />
      </QueryClientProvider>
    );
    const view = render(picker(projectId));
    return { read, status, select: (id: string | null) => view.rerender(picker(id)) };
  }

  const details = () => screen.queryByRole('button', { name: /Git details/ });

  // A mounted observer exercises the real query timer and visibility subscription together.
  it('polls at 60 seconds while visible and refreshes immediately on return', async () => {
    jest.useFakeTimers();
    const advance = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });
    try {
      const { read, status } = renderMain(0);
      await advance(59_999);
      expect(read).toHaveBeenCalledTimes(1);
      expect(details()).toBeNull();
      status.uncommittedFileCount = 1;
      await advance(1);
      expect(read).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(details()).toHaveTextContent(/^1 file$/);
      act(() => focusManager.setFocused(false));
      await advance(60_000);
      expect(read).toHaveBeenCalledTimes(2);
      act(() => focusManager.setFocused(true));
      await advance(1);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      focusManager.setFocused(undefined);
      jest.useRealTimers();
    }
  });

  // The trigger and portal must agree about which detached-HEAD data is applicable.
  it('shows only files for a detached checkout without a comparison', async () => {
    renderMain();
    const button = await screen.findByRole('button', { name: /Git details/ });
    expect(button).toHaveTextContent(/^1 file$/);
    fireEvent.click(button);
    expect(screen.getByText('Detached HEAD')).toBeInTheDocument();
    expect(screen.queryByText('Compared with')).toBeNull();
  });

  // A failed refetch retains cached data, so check both rendered surfaces with a real query client.
  it('removes stale counts and open details silently after a failed refresh', async () => {
    const { read } = renderMain();
    fireEvent.click(await screen.findByRole('button', { name: /Git details/ }));
    const dialog = screen.getByRole('dialog');
    read.mockResolvedValueOnce(json({}, 503));
    fireEvent(document, new Event('visibilitychange', { bubbles: true }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(details()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // Rerendering the same picker catches portal state that could survive a project change.
  it('clears open Main details immediately when switching projects', async () => {
    const { select } = renderMain();
    fireEvent.click(await screen.findByRole('button', { name: /Git details/ }));
    const dialog = screen.getByRole('dialog');
    select('project-2');
    expect(dialog).not.toBeInTheDocument();
    expect(details()).toBeNull();
  });

  // Only unmounting the observer exercises cancellation through the bound fetch.
  it('aborts the pending Main read on child selection', () => {
    const { read, select } = renderMain();
    const signal = read.mock.lastCall?.[1].signal;
    expect(signal.aborted).toBe(false);
    select(null);
    expect(signal.aborted).toBe(true);
  });
});

// The rendered trigger and its portal expose different subsets of the same Git data.
it('summarizes only changes and shows the base and zero counts in details', async () => {
  renderStrip(undefined, { ...track, behind: 0, uncommittedFileCount: 1 });
  const button = screen.getByRole('button', {
    name: /Git details.*Commits ahead 2.*Uncommitted files 1/,
  });
  expect(button).not.toHaveTextContent('behind');
  fireEvent.click(button);
  const details = within(await screen.findByRole('dialog', { name: 'Git details' }));
  expect(details.getByText('Track branch').nextElementSibling).toHaveTextContent(track.branch);
  expect(details.getByText('Base branch').nextElementSibling).toHaveTextContent(track.baseBranch);
  expect(details.getByText('Commits ahead').nextElementSibling).toHaveTextContent('2');
  expect(details.getByText('Commits behind').nextElementSibling).toHaveTextContent('0');
  expect(details.getByText('Uncommitted files').nextElementSibling).toHaveTextContent('1');
});

it('distinguishes unavailable Git counts from zero in both views', async () => {
  renderStrip(undefined, { ...track, ahead: null, behind: 0, uncommittedFileCount: null });
  const button = screen.getByRole('button', {
    name: /Git details.*Commits ahead unavailable.*Uncommitted files unavailable/,
  });
  expect(button).not.toHaveTextContent('0');
  fireEvent.click(button);
  const details = within(await screen.findByRole('dialog', { name: 'Git details' }));
  expect(details.getAllByText('Unavailable')).toHaveLength(2);
  expect(details.getByText('Commits behind').nextElementSibling).toHaveTextContent('0');
});

it('shows saved folders on a fresh page until they disappear from the track list', async () => {
  const base = track.checkoutPath + '.leftover-123';
  const savedFolders = [base, base + '.staged', base + '.modules'];
  const view = renderStrip(undefined, { ...track, ahead: 0, behind: 0, savedFolders });
  const list = screen.getByRole('list', { name: 'Saved track folders' });
  for (const path of savedFolders) expect(within(list).getByText(path)).toBeInTheDocument();
  view.setTrack(track);
  await act(async () => {
    await view.refresh();
  });
  await waitFor(() =>
    expect(screen.queryByRole('list', { name: 'Saved track folders' })).not.toBeInTheDocument(),
  );
});

describe('Chat track merge', () => {
  it.each([0, null])('warns that the base can advance when behind is %s', (behind) => {
    renderStrip(undefined, { ...track, behind });
    expect(
      within(openMerge()).getByText(/if the base branch has advanced.*without rerunning tests/i),
    ).toBeInTheDocument();
  });

  it('cancels without merging and waits for the server with the reviewed head and chosen removal option', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const { requests } = renderStrip(() => pending);

    let dialog = openMerge();
    expect(within(dialog).getByText(head)).toBeInTheDocument();
    expect(within(dialog).getByText(/without rerunning tests/)).toBeInTheDocument();
    expect(
      within(dialog).getByRole('checkbox', { name: 'Remove track after merge' }),
    ).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(requests).toEqual([]);

    dialog = openMerge();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Remove track after merge' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into develop' }));
    expect(await within(dialog).findByRole('button', { name: 'Processing...' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(within(dialog).getByRole('checkbox')).toBeDisabled();
    expect(requests).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/api/tracks/track-1/merge',
        body: { projectId, expectedHead: head, removeAfterMerge: false },
      }),
    ]);
    await act(async () =>
      finish(json({ outcome: 'merged', baseBranch: 'develop', oldSha: nextHead, newSha: head })),
    );
    expect(await within(dialog).findByText('Merged into develop.')).toBeInTheDocument();
    expect(requests.at(-1)).toMatchObject({ method: 'GET', path: '/api/tracks' });
  });

  // The dialog knows which checkout Git tried to update when it refused the merge.
  it('directs overlapping root edits to the actual base branch and keeps Git’s file list', async () => {
    const stderr = [
      'error: Your local changes to the following files would be overwritten by merge:',
      '\tsrc/board.ts',
      'Please commit your changes or stash them before you merge.',
      'Aborting',
    ].join('\n');
    renderStrip(() => json({ outcome: 'root_refused', details: { stderr } }));
    clickMerge();
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText(/src\/board\.ts/);
    expect(dialog).toHaveTextContent(
      'Merging would overwrite uncommitted changes in the project root on develop. Commit or stash those changes there, then retry the merge.',
    );
  });

  it.each<{
    result: TrackMergeResult;
    message: RegExp;
    file?: string;
  }>([
    {
      result: { outcome: 'dirty', files: [{ path: 'scratch.ts', status: ' M' }] },
      message: /agents to commit/,
      file: 'scratch.ts',
    },
    {
      result: { outcome: 'dirty', files: [], details: { differingEnvFiles: ['.env.local'] } },
      message: /environment files that differ from the root/i,
      file: '.env.local',
    },
    { result: { outcome: 'merge_in_progress' }, message: /unfinished merge/ },
    {
      result: {
        outcome: 'target_not_checked_out',
        details: { baseBranch: 'develop', rootBranch: 'release' },
      },
      message: /root currently has/,
      file: 'release',
    },
    {
      result: { outcome: 'preview_unavailable', details: { stderr: 'Preview diagnostic' } },
      message: /Preview diagnostic/,
    },
    {
      result: { outcome: 'update_failed', details: { stderr: 'Update diagnostic' } },
      message: /Update diagnostic/,
    },
    {
      result: { outcome: 'root_refused', details: { stderr: 'Root diagnostic' } },
      message: /Root diagnostic/,
    },
  ])(
    'shows the $result.outcome refusal and reloads the track',
    async ({ result, message, file }) => {
      const { requests } = renderStrip(() => json(result));
      clickMerge();
      const dialog = screen.getByRole('dialog');
      expect(await within(dialog).findByText(message)).toBeInTheDocument();
      if (file) expect(within(dialog).getByText(file)).toBeInTheDocument();
      if (result.outcome === 'root_refused') {
        expect(dialog).not.toHaveTextContent(/commit or stash/i);
      }
      if (result.outcome === 'dirty' && !result.files?.length) {
        expect(within(dialog).queryByText(/agents to commit/)).not.toBeInTheDocument();
      }
      expect(requests.at(-1)?.path).toBe('/api/tracks');
    },
  );

  it('refreshes a head mismatch and requires a separate confirmation of the new head', async () => {
    const { requests, setTrack } = renderStrip(() => {
      setTrack({ ...track, headSha: nextHead });
      return json({ outcome: 'head_mismatch', details: { currentHead: nextHead } });
    });
    clickMerge();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Review current head' }));
    expect(within(dialog).getByText(nextHead)).toBeInTheDocument();
    expect(requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge into develop' }));
    await waitFor(() => {
      expect(requests.filter(({ method }) => method === 'POST').at(-1)?.body).toMatchObject({
        expectedHead: nextHead,
        removeAfterMerge: true,
      });
    });
  });

  it('reloads a track updated from its base and offers removal after nothing to merge', async () => {
    const { setTrack } = renderStrip(() => {
      setTrack({ ...track, headSha: nextHead, ahead: 0, behind: 0 });
      return json({
        outcome: 'nothing_to_merge',
        baseBranch: 'develop',
        oldSha: nextHead,
        newSha: nextHead,
      });
    });
    clickMerge();
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText(/nothing to merge/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Git details/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(screen.getByRole('dialog', { name: 'Remove Parallel work?' })).toBeInTheDocument();
  });

  it.each([
    {
      files: ['opencode.json', '.claude/hooks/devchain-relay.sh'],
      devchainFiles: ['.claude/hooks/devchain-relay.sh'],
      recovery: 'Move the listed files out of this folder.',
    },
    {
      files: ['invalid�.txt'],
      devchainFiles: [],
      recovery: 'Rename the listed files to UTF-8 names.',
    },
  ])(
    'uses overwrite recovery guidance and marks only server-listed generated files',
    async ({ files, devchainFiles, recovery }) => {
      renderStrip(() =>
        json({
          outcome: 'untracked_overwrite',
          details: { recovery, path: track.checkoutPath, files, devchainFiles },
        }),
      );
      clickMerge();
      const dialog = screen.getByRole('dialog');
      expect(await within(dialog).findByText(recovery)).toBeInTheDocument();
      expect(within(dialog).getByText(track.checkoutPath)).toBeInTheDocument();
      const renderedFiles = within(dialog).getByRole('list', { name: 'Files' });
      const rows = within(renderedFiles).getAllByRole('listitem');
      expect(rows).toHaveLength(files.length);
      for (const [index, row] of rows.entries()) {
        const file = files[index];
        expect(within(row).getByText(file)).toBeInTheDocument();
        if (devchainFiles.includes(file)) {
          expect(within(row).getByText('Safe to delete')).toBeInTheDocument();
        } else {
          expect(within(row).queryByText('Safe to delete')).not.toBeInTheDocument();
        }
      }
    },
  );

  const briefOutcomes: TrackMergeResult[] = [
    { outcome: 'conflicts', files: ['conflict.ts'] },
    { outcome: 'merge_in_progress' },
  ];

  it.each(briefOutcomes)(
    'sends the conflict brief to the owner copy after $outcome',
    async (result) => {
      const { requests } = renderStrip(({ path }) =>
        path.endsWith('/conflict-brief')
          ? json({ status: 'delivered', results: [{ agentId: 'owner-copy', status: 'delivered' }] })
          : json(result),
      );
      clickMerge();
      const dialog = screen.getByRole('dialog');
      const send = await within(dialog).findByRole('button', { name: 'Send to Track Owner' });
      expect(requests.some(({ path }) => path.endsWith('/conflict-brief'))).toBe(false);
      fireEvent.click(send);
      expect(await within(dialog).findByText('Conflict brief sent.')).toBeInTheDocument();
      expect(requests.filter(({ path }) => path.endsWith('/conflict-brief'))).toEqual([
        expect.objectContaining({
          method: 'POST',
          path: '/api/tracks/track-1/conflict-brief',
          body: { projectId },
        }),
      ]);
    },
  );

  it('keeps the unfinished merge open when the fresh preview has no conflicts', async () => {
    const { requests } = renderStrip(({ path }) =>
      path.endsWith('/conflict-brief')
        ? json({ code: 'TRACK_NO_CONFLICTS', message: 'No conflicts in the preview.' }, 409)
        : json({ outcome: 'merge_in_progress' }),
    );
    clickMerge();
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(await dialog.findByRole('button', { name: 'Send to Track Owner' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('No conflicts in the preview.');
    expect(requests.filter(({ method }) => method !== 'GET').map(({ path }) => path)).toEqual([
      '/api/tracks/track-1/merge',
      '/api/tracks/track-1/conflict-brief',
    ]);
  });

  it.each(briefOutcomes)(
    'disables the conflict brief after $outcome when the track has no owner copy',
    async (result) => {
      renderStrip(() => json(result), { ...track, ownerAgentId: null, ownerCopy: null });
      clickMerge();
      const dialog = screen.getByRole('dialog');
      expect(
        await within(dialog).findByRole('button', { name: 'Send conflict brief' }),
      ).toBeDisabled();
      expect(within(dialog).getByText(/has no Project Owner copy/)).toBeInTheDocument();
    },
  );
});

describe('Chat track removal and recovery', () => {
  it('cancels removal and disables confirmation controls while a clean removal is pending', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const { requests, setTrack, summaryInvalidated } = renderStrip(() => pending);
    let dialog = openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(requests).toEqual([]);

    dialog = openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByRole('button', { name: 'Processing...' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(requests[0]).toMatchObject({ method: 'DELETE', path: '/api/tracks/track-1' });
    expect(requests[0]?.query.toString()).toBe(`projectId=${projectId}`);
    setTrack(null);
    expect(summaryInvalidated()).toBe(false);
    await act(async () => finish(json({ outcome: 'removed', trackId: track.id })));
    expect(summaryInvalidated()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
  });

  it.each(['WORKTREE_DIRTY', 'MERGE_IN_PROGRESS', 'WORKTREE_LOCAL_ENV'])(
    'requires a second destructive confirmation after %s',
    async (code) => {
      const files = code === 'WORKTREE_LOCAL_ENV' ? [] : [{ path: 'todo.txt', status: '??' }];
      const { requests, setTrack } = renderStrip(({ query }) => {
        if (!query.has('discard')) {
          return json(
            {
              code,
              message: 'Checkout has protected files.',
              details: { files, differingEnvFiles: ['.env.local'] },
            },
            409,
          );
        }
        setTrack(null);
        return json({ outcome: 'removed', trackId: track.id });
      });
      const dialog = openRemove();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
      const discardDialog = await screen.findByRole('dialog', {
        name: 'Discard changes and remove Parallel work?',
      });
      const confirmation = within(discardDialog);
      if (files.length) {
        expect(confirmation.getByRole('list', { name: 'Uncommitted files' })).toHaveTextContent(
          'todo.txt',
        );
      }
      expect(
        confirmation.getByRole('list', { name: /environment files that differ from the root/i }),
      ).toHaveTextContent('.env.local');
      expect(requests).toHaveLength(1);
      fireEvent.click(within(discardDialog).getByRole('button', { name: 'Discard and remove' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(requests[1]?.query.toString()).toBe(`projectId=${projectId}&discard=true`);
    },
  );

  it('cancels the discard confirmation without sending a destructive request', async () => {
    const { requests } = renderStrip(() =>
      json(
        {
          code: 'WORKTREE_DIRTY',
          message: 'Track has local changes.',
          details: { files: ['todo.txt'] },
        },
        409,
      ),
    );
    const dialog = openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    const discardDialog = await screen.findByRole('dialog', {
      name: 'Discard changes and remove Parallel work?',
    });
    fireEvent.click(within(discardDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(requests.map(({ query }) => query.toString())).toEqual([`projectId=${projectId}`]);
  });

  it('reports an unverifiable checkout without offering discard', async () => {
    renderStrip(() =>
      json(
        {
          code: 'WORKTREE_STATE_UNKNOWN',
          message: 'Could not verify the track checkout.',
        },
        409,
      ),
    );
    const dialog = openRemove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not verify');
    expect(
      within(dialog).queryByRole('button', { name: 'Discard and remove' }),
    ).not.toBeInTheDocument();
  });

  it.each([
    { status: 'creating', statusText: 'Creating…' },
    { status: 'removing', statusText: 'Removing…' },
  ] as const)('shows progress for a $status track', ({ status, statusText }) => {
    renderStrip(undefined, { ...track, status });
    expect(screen.getByRole('status')).toHaveTextContent(statusText);
    expect(
      within(openTrackActions()).queryByRole('menuitem', { name: /Merge|Remove/ }),
    ).not.toBeInTheDocument();
  });

  it.each([
    { status: 'failed', checkoutState: 'clean', label: 'Retry' },
    { status: 'active', checkoutState: 'missing', label: 'Restore' },
    { status: 'active', checkoutState: 'unregistered', label: 'Restore' },
  ] as const)(
    'offers $label for a $status track with a $checkoutState checkout',
    async ({ status, checkoutState, label }) => {
      const { requests, setTrack } = renderStrip(
        () => {
          setTrack(track);
          return json(track);
        },
        { ...track, status, checkoutState, ahead: null, behind: null, headSha: null },
      );
      if (status === 'failed') expect(screen.getByRole('status')).toHaveTextContent('Failed');
      if (checkoutState === 'missing')
        expect(screen.getByText(/checkout is missing/)).toBeInTheDocument();
      if (checkoutState === 'unregistered')
        expect(screen.getByText(/Move the unregistered folder/)).toBeInTheDocument();
      const menu = openTrackActions();
      expect(within(menu).queryByRole('menuitem', { name: /Merge into/ })).toBeNull();
      expect(within(menu).getByRole('menuitem', { name: 'Remove track…' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      fireEvent.keyDown(menu, { key: 'Escape' });
      fireEvent.click(screen.getByRole('button', { name: label }));
      await waitFor(() => expect(screen.queryByRole('button', { name: label })).toBeNull());
      await screen.findByRole('button', { name: /Git details/ });
      expect(
        within(openTrackActions()).getByRole('menuitem', { name: 'Merge into develop…' }),
      ).not.toHaveAttribute('aria-disabled', 'true');
      expect(requests[0]).toMatchObject({
        method: 'POST',
        path: `/api/tracks/track-1/${label.toLowerCase()}`,
        body: { projectId },
      });
    },
  );

  it.each(['clean', 'dirty'] as const)(
    'offers Restore alongside Merge and Remove on first render for a %s checkout with unfinished setup',
    async (checkoutState) => {
      const { setTrack } = renderStrip(
        () => {
          setTrack(track);
          return json(track);
        },
        { ...track, checkoutState, setupIncomplete: true },
      );
      const menu = openTrackActions();
      for (const name of ['Merge into develop…', 'Remove track…']) {
        expect(within(menu).getByRole('menuitem', { name })).not.toHaveAttribute(
          'aria-disabled',
          'true',
        );
      }
      fireEvent.keyDown(menu, { key: 'Escape' });
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(/setup did not finish/i)).not.toBeInTheDocument();
    },
  );

  it.each([
    { headSha: null, checkoutState: 'clean' },
    { headSha: head, checkoutState: 'wrong_branch' },
    { headSha: head, checkoutState: 'unknown' },
  ] as const)(
    'keeps the merge target discoverable with a $checkoutState checkout and unsuitable head or state',
    async (state) => {
      renderStrip(undefined, { ...track, ...state, ahead: 0, behind: 0 });
      expect(screen.getByRole('status')).toBeInTheDocument();
      const merge = within(openTrackActions()).getByRole('menuitem', {
        name: 'Merge into develop…',
      });
      expect(merge).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(merge);
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );
});
