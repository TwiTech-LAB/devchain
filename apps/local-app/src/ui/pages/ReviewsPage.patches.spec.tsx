import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ReviewsPage } from './ReviewsPage';

jest.mock('refractor', () => ({ refractor: { registered: () => false } }));
jest.mock('react-diff-view/style/index.css', () => ({}));
jest.mock('@/ui/hooks/useProjectSelection', () => ({
  useSelectedProject: () => ({
    selectedProject: { id: 'p' },
    selectedProjectId: 'p',
    projectsLoading: false,
  }),
}));
jest.mock('@/ui/hooks/useAppSocket', () => ({ useAppSocket: jest.fn() }));
jest.mock('@/ui/terminal-windows/TerminalSessionWindow', () => ({
  useTerminalWindowManager: () => jest.fn(),
}));
jest.mock('@/ui/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <>{children}</>,
  ResizablePanel: ({ children }: { children: ReactNode }) => <>{children}</>,
  ResizableHandle: () => null,
  useDefaultLayout: () => ({}),
}));

global.IntersectionObserver = class IntersectionObserver {
  readonly root = null;
  readonly rootMargin = '0px';
  readonly thresholds = [0];
  constructor(private callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this);
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
};

const changed = (path: string) => ({ path, status: 'modified', additions: 1, deletions: 0 });
function patch(path: string) {
  const suffix = path.includes(' ') ? '\t' : '';
  return `diff --git a/${path} b/${path}
--- a/${path}${suffix}
+++ b/${path}${suffix}
@@ -0,0 +1 @@
+content of ${path}
`;
}

function tree(...paths: string[]) {
  return {
    changes: { staged: paths.map(changed), unstaged: [], untracked: [] },
    diff: paths.map(patch).join(''),
  };
}

// Only the page with the real viewer exercises a poll between opening the form and submitting it.
function showPage(scope: string, workingTree: () => unknown, commitData?: () => unknown) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const comments: unknown[] = [];
  const review = {
    id: 'r',
    projectId: 'p',
    mode: commitData ? 'commit' : 'working_tree',
    status: 'draft',
    baseRef: 'HEAD',
    headRef: 'abc123',
  };
  const json = (data: unknown) => ({ ok: true, json: async () => data }) as Response;
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    switch (pathname) {
      case '/api/tracks':
        return json({
          items: [{ id: 't', name: 'Feature', status: 'active', branch: 'tracks/t' }],
          total: 1,
        });
      case '/api/reviews/active':
        return json({ review: commitData ? review : null });
      case '/api/reviews':
        return json(review);
      case '/api/git/working-tree':
        return json(workingTree());
      case '/api/git/commits':
        return json([{ sha: 'abc123', message: 'Commit A' }]);
      case '/api/git/commit/abc123':
        return json(commitData?.());
      case '/api/git/branches':
      case '/api/sessions':
        return json([]);
      case '/api/reviews/r/comments':
        if (init?.method === 'POST') {
          comments.push(JSON.parse(String(init.body)));
          return json({ id: 'c' });
        }
    }
    return json({ items: [], total: 0 });
  });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[scope === 'Main' ? '/reviews' : '/reviews?tr=t']}>
        <ReviewsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { comments, queryClient };
}

async function selectFile(path: string) {
  const files = await screen.findByRole('tree', { name: 'Changed files' });
  fireEvent.click(await within(files).findByText(path));
}
async function startComment(path: string) {
  const row = (await screen.findByText('content of ' + path)).closest('tr')!;
  fireEvent.mouseEnter(row);
  row.querySelectorAll('.diff-gutter').forEach((cell) => fireEvent.mouseEnter(cell));
  fireEvent.click(within(row).getByTitle('Add comment'));
  fireEvent.change(await screen.findByPlaceholderText(/Write a comment/), {
    target: { value: 'Review this' },
  });
}

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

// Captured from Git: shared.txt moved to moved.txt and edited (staged), then a new untracked
// shared.txt at the old path.
const movedPatch = `diff --git a/shared.txt b/moved.txt
similarity index 55%
rename from shared.txt
rename to moved.txt
index cfeb2ee..4fd947b 100644
--- a/shared.txt
+++ b/moved.txt
@@ -1,4 +1,4 @@
-original implementation
+updated implementation
 line two
 line three
 line four
`;
const wrapperPatch = `diff --git a/shared.txt b/shared.txt
new file mode 100644
index 0000000..84968c9
--- /dev/null
+++ b/shared.txt
@@ -0,0 +1 @@
+export * from "./moved";
`;
function movedTree(withWrapperPatch: boolean) {
  return {
    changes: {
      staged: [
        { path: 'moved.txt', oldPath: 'shared.txt', status: 'renamed', additions: 1, deletions: 1 },
      ],
      unstaged: [],
      untracked: ['shared.txt'],
    },
    diff: movedPatch + (withWrapperPatch ? wrapperPatch : ''),
    untrackedDiffsCapped: !withWrapperPatch,
    untrackedProcessed: withWrapperPatch ? 1 : 0,
    untrackedTotal: 1,
  };
}

describe.each(['Main', 'Feature'])('%s review patches', (scope) => {
  it('binds a comment on a new file at a moved path to that new file', async () => {
    const { comments } = showPage(scope, () => movedTree(true));
    await selectFile('shared.txt');
    expect(screen.queryByText('updated implementation')).toBeNull();
    const row = (await screen.findByText('export * from "./moved";')).closest('tr')!;
    fireEvent.mouseEnter(row);
    row.querySelectorAll('.diff-gutter').forEach((cell) => fireEvent.mouseEnter(cell));
    fireEvent.click(within(row).getByTitle('Add comment'));
    fireEvent.change(await screen.findByPlaceholderText(/Write a comment/), {
      target: { value: 'Review this' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() =>
      expect(comments).toEqual([
        expect.objectContaining({ filePath: 'shared.txt', lineStart: 1, side: 'new' }),
      ]),
    );
  });

  it('offers no lines for a new file at a moved path when its patch is past the cap', async () => {
    showPage(scope, () => movedTree(false));
    await selectFile('shared.txt');
    expect(screen.getByText('No diff is available for this file')).toBeInTheDocument();
    expect(screen.queryByText('updated implementation')).toBeNull();
    expect(screen.queryByTitle('Add comment')).toBeNull();
    await selectFile('moved.txt');
    expect(await screen.findByText('updated implementation')).toBeInTheDocument();
  });

  describe('working tree poll', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(async () => {
      cleanup();
      await jest.runOnlyPendingTimersAsync();
      jest.useRealTimers();
    });

    it.each(['unified', 'split'])(
      'drops the %s form on removal and posts only against the next selected file',
      async (view) => {
        let data = tree('feature.txt', 'other.txt');
        const { comments } = showPage(scope, () => data);
        await selectFile('feature.txt');
        if (view === 'split') fireEvent.click(await screen.findByTitle('Side-by-side view'));
        await startComment('feature.txt');
        data = tree('other.txt');
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        expect(await screen.findByText('Select a file to view diff')).toBeInTheDocument();
        expect(screen.queryByPlaceholderText(/Write a comment/)).toBeNull();
        expect(screen.queryByText('content of other.txt')).toBeNull();
        expect(comments).toEqual([]);
        await selectFile('other.txt');
        await startComment('other.txt');
        fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
        await waitFor(() =>
          expect(comments).toEqual([
            expect.objectContaining({ filePath: 'other.txt', lineStart: 1, side: 'new' }),
          ]),
        );
      },
    );
  });

  it('keeps the cap notice and offers no lines for the 51st untracked file', async () => {
    const names = Array.from({ length: 51 }, (_, i) => 'file-' + (i + 1) + '.txt');
    showPage(scope, () => ({
      changes: { staged: [], unstaged: [], untracked: names },
      diff: names.slice(0, 50).map(patch).join(''),
      untrackedDiffsCapped: true,
      untrackedProcessed: 50,
      untrackedTotal: 51,
    }));
    await selectFile('file-51.txt');
    expect(screen.getByTitle('Showing diffs for 50 of 51 untracked files')).toBeInTheDocument();
    expect(screen.getByText('No diff is available for this file')).toBeInTheDocument();
    expect(screen.queryByText('content of file-1.txt')).toBeNull();
    expect(screen.queryByTitle('Add comment')).toBeNull();
  });

  it('never substitutes another commit patch and clears a selection missing from refreshed commit data', async () => {
    let files = ['feature.txt', 'other.txt'];
    const { queryClient } = showPage(
      scope,
      () => tree(),
      () => ({ sha: 'abc123', changedFiles: files.map(changed), diff: patch('other.txt') }),
    );
    await selectFile('feature.txt');
    expect(screen.getByText('No diff is available for this file')).toBeInTheDocument();
    expect(screen.queryByText('content of other.txt')).toBeNull();
    await selectFile('other.txt');
    await startComment('other.txt');
    files = ['feature.txt'];
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    expect(await screen.findByText('Select a file to view diff')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Write a comment/)).toBeNull();
  });

  it('retains a draft for a file still listed and binds a new draft to the selected spaced path', async () => {
    const { comments, queryClient } = showPage(scope, () => tree('café.txt', 'My File.txt'));
    await selectFile('café.txt');
    await startComment('café.txt');
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    expect(screen.getByDisplayValue('Review this')).toBeInTheDocument();
    await selectFile('My File.txt');
    expect(screen.queryByPlaceholderText(/Write a comment/)).toBeNull();
    await startComment('My File.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() =>
      expect(comments).toEqual([expect.objectContaining({ filePath: 'My File.txt' })]),
    );
  });
});
