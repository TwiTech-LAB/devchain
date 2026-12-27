import type { AnalyticsSpendDto, AnalyticsSpendEpicDto } from '@/modules/analytics/analytics.dto';
import type { SpendCell } from './analytics-quick';

const none = { usd: null, tokens: 0, incomplete: false };

export const spendCell = (cell: Partial<SpendCell>): SpendCell => ({
  role: 'building',
  provider: 'claude',
  model: 'opus',
  ...none,
  ...cell,
});

export const spendEpic = (
  epic: Partial<AnalyticsSpendEpicDto> & { rootId: string },
): AnalyticsSpendEpicDto =>
  ({
    title: epic.rootId,
    deleted: false,
    unclassified: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    finishedAt: null,
    state: 'open',
    statusLabel: 'Done',
    statusMeaning: 'done',
    trackId: null,
    removedTrack: false,
    taskCount: 0,
    remediationCount: 0,
    reviewRounds: 0,
    codingModels: [],
    cells: [],
    original: none,
    corrections: none,
    exact: none,
    estimated: none,
    ...epic,
  }) as AnalyticsSpendEpicDto;

export const spendResponse = (
  epics: AnalyticsSpendEpicDto[],
  rest: Partial<AnalyticsSpendDto> = {},
): AnalyticsSpendDto => ({ epics, otherEpics: none, notTied: none, ...rest }) as AnalyticsSpendDto;
