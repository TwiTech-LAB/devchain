import { AnalyticsUsageService } from './analytics-usage.service';
import { Controller, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../common/http/api-contract';
import { TrackQuerySchema } from '../storage/models/track-query';
import type {
  AnalyticsGatesDto,
  AnalyticsOpenReviewsDto,
  AnalyticsOverviewDto,
  AnalyticsSpendDto,
  AnalyticsUsageDto,
  AnalyticsWorkUsageDto,
  AnalyticsWorkDetailDto,
  AnalyticsWorkListDto,
} from './analytics.dto';
import { AnalyticsService, workFilters } from './analytics.service';
import { MAX_OPEN_REVIEW_ROWS } from './open-reviews';

const ScopeQuerySchema = z.object({
  projectId: z.string().uuid(),
  track: TrackQuerySchema,
});
const RangeQuerySchema = ScopeQuerySchema.extend({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});
const WorkQuerySchema = RangeQuerySchema.extend({
  filter: z.enum(workFilters).optional(),
  state: z.string().trim().min(1).max(64).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  cursor: z.string().min(1).max(512).optional(),
});
const WorkWireQuerySchema = WorkQuerySchema.extend({
  limit: z.union([z.string(), WorkQuerySchema.shape.limit.unwrap()]).optional(),
  offset: z.union([z.string(), WorkQuerySchema.shape.offset.unwrap()]).optional(),
});
const PagedRangeQuerySchema = WorkQuerySchema.omit({ filter: true, state: true, q: true });
const PagedRangeWireQuerySchema = WorkWireQuerySchema.omit({ filter: true, state: true, q: true });
const OpenReviewsQuerySchema = WorkQuerySchema.pick({
  projectId: true,
  track: true,
  cursor: true,
}).extend({ limit: z.coerce.number().int().min(1).max(MAX_OPEN_REVIEW_ROWS).optional() });
const OpenReviewsWireQuerySchema = OpenReviewsQuerySchema.extend({
  limit: z.union([z.string(), OpenReviewsQuerySchema.shape.limit.unwrap()]).optional(),
});
const EpicIdSchema = z.string().uuid();

@Controller('api/analytics')
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly usage: AnalyticsUsageService,
  ) {}

  @Get('overview')
  @ApiContract({
    id: 'analytics.get-overview',
    summary: 'Get the coverage, measures and chart buckets of a project’s delivery work.',
    description:
      'The cohort is the delivery roots created in [from, to). Omit from for all time and to for now.',
    effect: 'read',
    routing: 'project',
    query: RangeQuerySchema,
  })
  getOverview(@Query() query: unknown): Promise<AnalyticsOverviewDto> {
    return this.analytics.getOverview(RangeQuerySchema.parse(query));
  }

  @Get('spend')
  @ApiContract({
    id: 'analytics.get-spend',
    summary:
      'Get the estimated cost and tokens of a project by day, epic, role and model, with the epics created or finished in the period.',
    description:
      'The period is the whole UTC days that [from, to) touches. Omit from for all time and to for now. total is the usage on those days; notTied and otherEpics are the parts of it that are on no epic and on an epic that is not in the list. Each epic in epics has its whole usage, also from outside the period. usd is null when nothing in the amount has a price, and incomplete is true when a part has none. An estimate is not a bill. Not paged.',
    effect: 'read',
    routing: 'project',
    query: RangeQuerySchema,
  })
  getSpend(@Query() query: unknown): Promise<AnalyticsSpendDto> {
    return this.usage.getSpend(RangeQuerySchema.parse(query));
  }

  @Get('work')
  @ApiContract({
    id: 'analytics.list-work',
    summary: 'List the delivery roots of a project, newest first, with filter and paging.',
    description:
      'The filter, state and q fields apply to the whole cohort before paging. total counts the matching roots. To read the next page, pass nextCursor as cursor with the same other fields; a cursor page never repeats or skips a root when the set changes. nextCursor is null on the last page. setKey identifies the whole filtered set: a page whose setKey differs from the first page was cut from a changed set.',
    effect: 'read',
    routing: 'project',
    query: WorkWireQuerySchema,
  })
  listWork(@Query() query: unknown): Promise<AnalyticsWorkListDto> {
    return this.analytics.listWork(WorkQuerySchema.parse(query));
  }

  @Get('work/:epicId')
  @ApiContract({
    id: 'analytics.get-work',
    summary: 'Get the phase history of one delivery root, also after it was deleted.',
    effect: 'read',
    routing: 'project',
    query: ScopeQuerySchema,
  })
  getWork(
    @Param('epicId') epicId: string,
    @Query() query: unknown,
  ): Promise<AnalyticsWorkDetailDto> {
    return this.analytics.getWork({
      ...ScopeQuerySchema.parse(query),
      epicId: EpicIdSchema.parse(epicId),
    });
  }

  @Get('gates')
  @ApiContract({
    id: 'analytics.get-gates',
    summary: 'Get the code review measures of the project.',
    description:
      'Select requests recorded in [from, to). First-pass uses the first decision date per phase. Each measure lists the phases behind it.',
    effect: 'read',
    routing: 'project',
    query: RangeQuerySchema,
  })
  getGates(@Query() query: unknown): Promise<AnalyticsGatesDto> {
    return this.analytics.getGates(RangeQuerySchema.parse(query));
  }

  @Get('open-reviews')
  @ApiContract({
    id: 'analytics.list-open-reviews',
    summary:
      'List the code review requests of a project that still wait for a delivery or a decision.',
    description:
      'track is main (the default), all or a track ID, and applies to the current track of each phase. Newest first. state is open, undelivered or delivery_not_confirmed. epicIds holds the epics that wait. total counts all waiting requests in the scope. A page can hold fewer rows than limit: read until nextCursor is null, passing it as cursor with the same project and track.',
    effect: 'read',
    routing: 'project',
    query: OpenReviewsWireQuerySchema,
  })
  listOpenReviews(@Query() query: unknown): Promise<AnalyticsOpenReviewsDto> {
    return this.analytics.listOpenReviews(OpenReviewsQuerySchema.parse(query));
  }

  @Get('usage')
  @ApiContract({
    id: 'analytics.get-usage',
    summary:
      'Get recorded usage and its estimated cost by work group, role and observed model, the agent time of the phases started, and a page of runs.',
    description:
      'Filters runs by start time and launch track. Totals cover the whole selected range. To read the next page of runs, pass nextCursor as cursor with the same other fields. nextCursor is null on the last page. setKey identifies the whole selected set of runs.',
    effect: 'read',
    routing: 'project',
    query: PagedRangeWireQuerySchema,
  })
  getUsage(@Query() query: unknown): Promise<AnalyticsUsageDto> {
    return this.usage.getUsage(PagedRangeQuerySchema.parse(query));
  }

  @Get('work/:epicId/usage')
  @ApiContract({
    id: 'analytics.get-work-usage',
    summary:
      'Get recorded usage, estimated cost and agent time of this phase, separating shared runs. placed is the usage of the phase with its share of shared runs, as in analytics.get-spend.',
    effect: 'read',
    routing: 'project',
    query: ScopeQuerySchema,
  })
  getWorkUsage(
    @Param('epicId') epicId: string,
    @Query() query: unknown,
  ): Promise<AnalyticsWorkUsageDto> {
    return this.usage.getWorkUsage({
      ...ScopeQuerySchema.parse(query),
      epicId: EpicIdSchema.parse(epicId),
    });
  }
}
