import {
  describeBlocking,
  parseStatusLabels,
  resolveStatusGuard,
  skippedResult,
} from './epic-status-guard';
import type { Status } from '../../storage/models/domain.models';

const PROJECT_ID = 'project-1';
const TRACK_A = { trackId: 'track-a' };

function makeStatus(id: string, label: string): Status {
  return {
    id,
    projectId: PROJECT_ID,
    label,
    color: '#123456',
    position: 1,
    mcpHidden: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('parseStatusLabels', () => {
  it('returns an empty array for non-string values', () => {
    expect(parseStatusLabels(null)).toEqual([]);
    expect(parseStatusLabels(undefined)).toEqual([]);
    expect(parseStatusLabels(42)).toEqual([]);
    expect(parseStatusLabels(['Review'])).toEqual([]);
    expect(parseStatusLabels({ value: 'Review' })).toEqual([]);
  });

  it('returns an empty array for whitespace-only input', () => {
    expect(parseStatusLabels('   ')).toEqual([]);
    expect(parseStatusLabels(' , , ')).toEqual([]);
  });

  it('splits on commas, trims each part, and drops empty parts including trailing commas', () => {
    expect(parseStatusLabels(' In Progress , Review ,,')).toEqual(['In Progress', 'Review']);
  });

  it('deduplicates case-insensitively and keeps the first spelling', () => {
    expect(parseStatusLabels('Review, REVIEW, review, In Progress, in progress')).toEqual([
      'Review',
      'In Progress',
    ]);
  });
});

describe('resolveStatusGuard', () => {
  let storage: {
    listStatuses: jest.Mock;
    listProjectEpics: jest.Mock;
  };

  beforeEach(() => {
    storage = {
      listStatuses: jest.fn().mockResolvedValue({ items: [], total: 0 }),
      listProjectEpics: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    };
  });

  it('loads statuses with the fixed 1000-entry window', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-review', 'Review')],
      total: 1,
    });
    storage.listProjectEpics.mockResolvedValue({ items: [], total: 0 });

    await resolveStatusGuard(storage, PROJECT_ID, 'main', 'Review');

    expect(storage.listStatuses).toHaveBeenCalledWith(PROJECT_ID, {
      limit: 1000,
      offset: 0,
    });
  });

  it('returns no guard without touching storage when no labels are given', async () => {
    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', '');

    expect(result).toEqual({ ok: true, blocking: [] });
    expect(storage.listStatuses).not.toHaveBeenCalled();
    expect(storage.listProjectEpics).not.toHaveBeenCalled();
  });

  it('fails closed listing every unknown label and counts nothing', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-review', 'Review')],
      total: 1,
    });

    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', 'Review, Nope, Missing');

    expect(result).toEqual({ ok: false, unknownLabels: ['Nope', 'Missing'] });
    expect(storage.listProjectEpics).not.toHaveBeenCalled();
  });

  it('matches labels case-insensitively after trimming on both sides', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-review', '  REVIEW ')],
      total: 1,
    });
    storage.listProjectEpics.mockResolvedValue({ items: [], total: 3 });

    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', ' review ');

    expect(result).toEqual({
      ok: true,
      blocking: [{ statusId: 'status-review', label: 'review', count: 3 }],
    });
  });

  it.each([
    { scope: 'main' as const, name: 'Main' },
    { scope: TRACK_A, name: 'a named track' },
  ])(
    'counts per matched status id in $name with excludeMcpHidden and a zero-row window',
    async ({ scope }) => {
      storage.listStatuses.mockResolvedValue({
        items: [makeStatus('status-review', 'Review')],
        total: 1,
      });
      storage.listProjectEpics.mockResolvedValue({ items: [], total: 2 });

      await resolveStatusGuard(storage, PROJECT_ID, scope, 'Review');

      expect(storage.listProjectEpics).toHaveBeenCalledTimes(1);
      expect(storage.listProjectEpics).toHaveBeenCalledWith(PROJECT_ID, {
        statusId: 'status-review',
        trackScope: scope,
        excludeMcpHidden: true,
        limit: 0,
        offset: 0,
      });
    },
  );

  it('propagates a failed count instead of treating it as zero', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-review', 'Review')],
      total: 1,
    });
    storage.listProjectEpics.mockRejectedValue(new Error('database is locked'));

    await expect(resolveStatusGuard(storage, PROJECT_ID, TRACK_A, 'Review')).rejects.toThrow(
      'database is locked',
    );
  });

  it('reports one entry per matching status when a label is not unique, ordered by status id', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-b', 'In Progress'), makeStatus('status-a', 'In Progress')],
      total: 2,
    });
    storage.listProjectEpics.mockImplementation(
      (
        _projectId: string,
        options: {
          statusId: string;
        },
      ) =>
        Promise.resolve({
          items: [],
          total: options.statusId === 'status-a' ? 2 : 3,
        }),
    );

    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', 'In Progress');

    expect(storage.listProjectEpics).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      ok: true,
      blocking: [
        { statusId: 'status-a', label: 'In Progress', count: 2 },
        { statusId: 'status-b', label: 'In Progress', count: 3 },
      ],
    });
    if (result.ok) {
      expect(describeBlocking(result.blocking)).toBe('Skipped: 5 epic(s) still in In Progress');
    }
  });

  it('orders blocking entries by input label order then status id', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-z', 'Review'), makeStatus('status-a', 'In Progress')],
      total: 2,
    });
    storage.listProjectEpics.mockResolvedValue({ items: [], total: 1 });

    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', 'Review, In Progress');

    expect(result).toEqual({
      ok: true,
      blocking: [
        { statusId: 'status-z', label: 'Review', count: 1 },
        { statusId: 'status-a', label: 'In Progress', count: 1 },
      ],
    });
  });

  it('omits zero-count statuses from blocking while keeping non-zero ones', async () => {
    storage.listStatuses.mockResolvedValue({
      items: [makeStatus('status-a', 'In Progress'), makeStatus('status-b', 'In Progress')],
      total: 2,
    });
    storage.listProjectEpics.mockImplementation(
      (
        _projectId: string,
        options: {
          statusId: string;
        },
      ) =>
        Promise.resolve({
          items: [],
          total: options.statusId === 'status-b' ? 4 : 0,
        }),
    );

    const result = await resolveStatusGuard(storage, PROJECT_ID, 'main', 'In Progress');

    expect(result).toEqual({
      ok: true,
      blocking: [{ statusId: 'status-b', label: 'In Progress', count: 4 }],
    });
  });
});

describe('skippedResult', () => {
  it('returns a typed epic_status skip with the summed count', () => {
    expect(
      skippedResult([
        { statusId: 'status-a', label: 'In Progress', count: 2 },
        { statusId: 'status-b', label: 'Review', count: 1 },
      ]),
    ).toEqual({
      success: true,
      message: 'Skipped: 3 epic(s) still in In Progress, Review',
      data: {
        skipped: true,
        blocking: [
          { statusId: 'status-a', label: 'In Progress', count: 2 },
          { statusId: 'status-b', label: 'Review', count: 1 },
        ],
      },
      retryable: false,
      skipReason: 'epic_status',
      skipCount: 3,
    });
  });
});

describe('describeBlocking', () => {
  it('renders the exact skip message with summed counts and distinct labels', () => {
    expect(
      describeBlocking([
        { statusId: 'status-a', label: 'In Progress', count: 2 },
        { statusId: 'status-b', label: 'Review', count: 1 },
      ]),
    ).toBe('Skipped: 3 epic(s) still in In Progress, Review');
  });
});
