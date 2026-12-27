import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EpicFormDialog, type EpicFormDialogProps } from './EpicFormDialog';
import type { Epic } from './types';

// Layer: component. The rule decides from the query state and the props, so the real
// React Query client and a deferred list fetch are the cheapest layer that shows it.
const fetchMock = jest.fn();

jest.mock('@/ui/hooks/useFetchFactory', () => ({
  useFetchFactory: () => fetchMock,
  useAmbientBackend: () => 'home',
}));

const PROJECT_ID = 'project-1';
const TRACK_ID = 'track-1';

function epic(id: string, overrides: Partial<Epic> = {}): Epic {
  return {
    id,
    projectId: PROJECT_ID,
    trackId: null,
    title: `Epic ${id}`,
    description: null,
    statusId: 'status-1',
    parentId: null,
    agentId: null,
    version: 1,
    kind: 'phase',
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Epic;
}

const PAGE = epic('page');
const OTHER = epic('other');
const sourcesKey = (trackId?: string) => [
  'epics',
  PROJECT_ID,
  'home',
  'remediation-sources',
  trackId ?? 'main',
];

/** Each list request waits until the test answers it. */
let listRequests: Array<{ resolve: (items: Epic[]) => void; fail: () => void }>;

beforeEach(() => {
  listRequests = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    (url: string) =>
      new Promise<Response>((resolve) => {
        if (!url.startsWith('/api/epics?')) throw new Error(`Unexpected request ${url}`);
        listRequests.push({
          resolve: (items) =>
            resolve({ ok: true, json: async () => ({ items, total: items.length }) } as Response),
          fail: () => resolve({ ok: false, json: async () => ({}) } as Response),
        });
      }),
  );
});

let activeClient: QueryClient;

async function answerList(items: Epic[] | 'fail') {
  await waitFor(() => expect(listRequests.length).toBeGreaterThan(0));
  const request = listRequests.shift()!;
  await act(async () => {
    if (items === 'fail') request.fail();
    else request.resolve(items);
  });
  await waitFor(() => expect(activeClient.isFetching()).toBe(0));
}

function setup(props: Partial<EpicFormDialogProps>, warm?: Epic[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  activeClient = client;
  if (warm) client.setQueryData(sourcesKey(props.trackId), warm);
  const base: EpicFormDialogProps = {
    open: true,
    onOpenChange: jest.fn(),
    projectId: PROJECT_ID,
    parentId: 'none',
    onParentChange: jest.fn(),
    parentCandidates: [],
    hasParentFilter: false,
    activeParent: null,
    onSubmit: jest.fn(),
    onCancel: jest.fn(),
    isSubmitting: false,
  };
  const view = render(
    <QueryClientProvider client={client}>
      <EpicFormDialog {...base} {...props} />
    </QueryClientProvider>,
  );
  const form = within(screen.getByRole('dialog', { name: 'Create Epic' }));
  return {
    client,
    form,
    picker: () => form.getByRole('combobox', { name: 'Original phase (required)' }),
    submit: () => form.getByRole('button', { name: 'Create' }),
    typeTitle: () =>
      fireEvent.change(form.getByLabelText('Title *'), { target: { value: 'Follow up' } }),
    rerender: (next: Partial<EpicFormDialogProps>) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <EpicFormDialog {...base} {...props} {...next} />
        </QueryClientProvider>,
      ),
  };
}

const PLACEHOLDER = 'Choose a phase or general epic';

describe('EpicFormDialog remediation source', () => {
  it('row 1: detail, empty cache: preselects once the list resolves with the row', async () => {
    const { picker, submit, typeTitle } = setup({ initialSource: PAGE });
    typeTitle();
    expect(submit()).toBeDisabled();
    await answerList([PAGE, OTHER]);
    expect(picker()).toHaveTextContent(PAGE.title);
    expect(submit()).toBeEnabled();
  });

  it('row 2: detail, warm cache with the row: preselects at once', () => {
    const { picker, submit, typeTitle } = setup({ initialSource: PAGE }, [PAGE]);
    typeTitle();
    expect(picker()).toHaveTextContent(PAGE.title);
    expect(submit()).toBeEnabled();
  });

  it('row 3: detail, warm cache without the row: keeps the ID pending, then preselects', async () => {
    const { picker, submit, typeTitle } = setup({ initialSource: PAGE }, [OTHER]);
    typeTitle();
    expect(picker()).toHaveTextContent(PAGE.title);
    expect(submit()).toBeDisabled();
    await answerList([OTHER, PAGE]);
    expect(picker()).toHaveTextContent(PAGE.title);
    expect(submit()).toBeEnabled();
  });

  it('row 4: detail, warm cache without the row: clears when the new list still lacks it', async () => {
    const { picker, submit, typeTitle } = setup({ initialSource: PAGE }, [OTHER]);
    typeTitle();
    await answerList([OTHER]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
    expect(submit()).toBeDisabled();
  });

  it('row 5: detail: clears when the page epic becomes a backlog while open, keeping typed fields', async () => {
    const { form, picker, submit, typeTitle, rerender } = setup({ initialSource: PAGE }, [PAGE]);
    typeTitle();
    rerender({ initialSource: { ...PAGE, kind: 'backlog', version: 2 } });
    expect(picker()).toHaveTextContent(PLACEHOLDER);
    expect(form.getByLabelText('Title *')).toHaveValue('Follow up');
    expect(submit()).toBeDisabled();
  });

  it('row 6: detail: stays cleared when the page epic becomes a phase again', async () => {
    const { picker, submit, typeTitle, rerender } = setup({ initialSource: PAGE }, [PAGE]);
    typeTitle();
    rerender({ initialSource: { ...PAGE, kind: 'backlog', version: 2 } });
    rerender({ initialSource: { ...PAGE, kind: 'phase', version: 3 } });
    await answerList([{ ...PAGE, version: 3 }]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
    expect(submit()).toBeDisabled();
  });

  it('row 7: detail, source not eligible at mount: preselects nothing', async () => {
    const backlog = { ...PAGE, kind: 'backlog' as const };
    const { picker } = setup({ initialSource: backlog }, [OTHER]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
    await answerList([OTHER]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
  });

  async function chooseOnBoard(picker: () => HTMLElement) {
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Type' }));
    await user.click(await screen.findByRole('option', { name: 'Remediation' }));
    await answerList([OTHER]);
    await user.click(picker());
    await user.click(await screen.findByRole('option', { name: OTHER.title }));
    expect(picker()).toHaveTextContent(OTHER.title);
  }

  it('row 8: Board: clears a user selection when a refetch lacks it, keeping typed fields', async () => {
    const { client, form, picker, typeTitle } = setup({}, [OTHER]);
    typeTitle();
    await chooseOnBoard(picker);
    void client.invalidateQueries({ queryKey: sourcesKey() });
    await answerList([]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
    expect(form.getByLabelText('Title *')).toHaveValue('Follow up');
  });

  it('row 9: Board: clears the selection when the track changes', async () => {
    const { picker, rerender } = setup({}, [OTHER]);
    await chooseOnBoard(picker);
    rerender({ trackId: TRACK_ID, trackName: 'Feature' });
    expect(picker()).not.toHaveTextContent(OTHER.title);
    await answerList([{ ...OTHER, trackId: TRACK_ID }]);
    expect(picker()).toHaveTextContent(PLACEHOLDER);
  });

  it('row 10: detail: keeps the ID and blocks Create when the list request fails', async () => {
    const { form, picker, submit, typeTitle } = setup({ initialSource: PAGE });
    typeTitle();
    await answerList('fail');
    expect(picker()).toHaveTextContent(PAGE.title);
    expect(submit()).toBeDisabled();
    expect(form.getByRole('alert')).toHaveTextContent('Could not load original phases.');
  });
});
