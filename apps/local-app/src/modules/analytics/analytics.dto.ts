import type { AnalyticsUsageService } from './analytics-usage.service';
import type { AnalyticsService } from './analytics.service';
import type { UsageGroup } from './usage-groups';

export type AnalyticsGatesDto = Awaited<ReturnType<AnalyticsService['getGates']>>;
export type AnalyticsPhaseReviewsDto = AnalyticsWorkDetailDto['reviews'];
export type AnalyticsReviewRequestDto = AnalyticsPhaseReviewsDto['requests'][number];
export type AnalyticsReviewRoundDto = AnalyticsPhaseReviewsDto['rounds'][number];
export type AnalyticsFindingsDto = AnalyticsGatesDto['findings'];
export type AnalyticsReviewTimelineItemDto = Extract<
  AnalyticsWorkDetailDto['timeline'][number],
  { requestId: string }
>;
export type AnalyticsOpenReviewsDto = Awaited<ReturnType<AnalyticsService['listOpenReviews']>>;

export type AnalyticsOverviewDto = Awaited<ReturnType<AnalyticsService['getOverview']>>;
export type AnalyticsWorkListDto = Awaited<ReturnType<AnalyticsService['listWork']>>;
export type AnalyticsWorkItemDto = AnalyticsWorkListDto['items'][number];
export type AnalyticsWorkDetailDto = Awaited<ReturnType<AnalyticsService['getWork']>>;

export type AnalyticsUsageDto = Awaited<ReturnType<AnalyticsUsageService['getUsage']>>;
export type AnalyticsWorkUsageDto = Awaited<ReturnType<AnalyticsUsageService['getWorkUsage']>>;
export type AnalyticsSpendDto = Awaited<ReturnType<AnalyticsUsageService['getSpend']>>;
export type AnalyticsSpendEpicDto = AnalyticsSpendDto['epics'][number];
export type AnalyticsPlacedDto = AnalyticsWorkUsageDto['placed'];
export type AnalyticsUsageGroupDto = AnalyticsUsageDto['groups'][UsageGroup];
export type AnalyticsRoleUsageDto = AnalyticsUsageDto['byRole'][number];
export type AnalyticsAgentTimeDto = AnalyticsUsageDto['agentTime'];
export type AnalyticsAcceptanceDto = AnalyticsWorkUsageDto['accepted'];
