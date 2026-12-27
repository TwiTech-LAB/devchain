import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useEpicExternalSourcesBatch } from './useEpicExternalSourcesBatch';
import { useEpicRelationCountsBatch } from './useEpicRelationCountsBatch';
import { useEpicTimeSummariesBatch } from './useEpicTimeSummariesBatch';

const fetchMock = jest.fn();
jest.mock('@/ui/hooks/useFetchFactory', () => ({ useFetchFactory: () => fetchMock }));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
  >
    {children}
  </QueryClientProvider>
);
const ids = (count: number) =>
  Array.from({ length: count }, (_, index) => `epic-${String(index).padStart(4, '0')}`);

// Every batch route refuses more than 1,000 IDs, and a large Board has more roots.
describe.each([
  [
    'relations',
    (epicIds: string[]) => {
      const { counts, query } = useEpicRelationCountsBatch(epicIds);
      return { values: counts, query };
    },
    { related: 1, blocks: 0, blockedBy: 0, total: 1 },
  ],
  [
    'external sources',
    (epicIds: string[]) => {
      const { sources, query } = useEpicExternalSourcesBatch(epicIds);
      return { values: sources, query };
    },
    { provider: 'jira' },
  ],
  [
    'time totals',
    (epicIds: string[]) => {
      const { totals, query } = useEpicTimeSummariesBatch(epicIds);
      return { values: totals, query };
    },
    { totalMinutes: 5 },
  ],
])('the batch of %s', (_, useBatch, item) => {
  let sizes: number[];
  let refuse: (size: number) => boolean;
  beforeEach(() => {
    sizes = [];
    refuse = (size) => size > 1000;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const { epicIds } = JSON.parse(String(init.body)) as { epicIds: string[] };
      sizes.push(epicIds.length);
      const items = epicIds.map((epicId) => ({ epicId, ...item }));
      return { ok: !refuse(epicIds.length), json: async () => ({ items }) };
    });
  });

  it.each([
    [1000, [1000]],
    [2001, [1000, 1000, 1]],
  ])('reads %d epics in requests of %j', async (count, expected) => {
    const epicIds = ids(count);
    const { result } = renderHook(() => useBatch(epicIds), { wrapper });
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    expect(sizes).toEqual(expected);
    expect([...result.current.values!.keys()]).toEqual(epicIds);
  });

  it('fails as a whole when one part fails', async () => {
    refuse = (size) => size === 1;
    const epicIds = ids(1001);
    const { result } = renderHook(() => useBatch(epicIds), { wrapper });
    await waitFor(() => expect(result.current.query.isError).toBe(true));
    expect(result.current.values!.size).toBe(0);
  });
});
