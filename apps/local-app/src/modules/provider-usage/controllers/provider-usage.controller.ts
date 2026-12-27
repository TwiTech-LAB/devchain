import { ApiContract } from '../../../common/http/api-contract';
import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { PROVIDER_USAGE_INTERVAL_LIMITS, type ProviderUsageResponse } from '@devchain/shared';
import { ProviderUsageService } from '../services/provider-usage.service';

const ProviderUsageQuerySchema = z.object({
  projectId: z.string().min(1),
  /** From the shortest hover age to the longest open-project age. */
  maxAgeSec: z.coerce
    .number()
    .int()
    .min(PROVIDER_USAGE_INTERVAL_LIMITS.hoverMaxAgeSec.min)
    .max(PROVIDER_USAGE_INTERVAL_LIMITS.openProjectMaxAgeMin.max * 60)
    .optional(),
});

// Query values arrive as text. The handler coerces and validates the age after dispatch.
const ProviderUsageWireQuerySchema = ProviderUsageQuerySchema.extend({
  maxAgeSec: z.union([z.string(), ProviderUsageQuerySchema.shape.maxAgeSec.unwrap()]).optional(),
});

@Controller('api/provider-usage')
export class ProviderUsageController {
  constructor(private readonly usage: ProviderUsageService) {}

  @Get()
  @ApiContract({
    id: 'provider-usage.get',
    summary:
      'Get usage snapshots, quota and usage limits for the provider accounts used by a project.',
    effect: ({ query }) => (query?.maxAgeSec === undefined ? 'read' : 'write'),
    routing: 'project',
    description:
      'Omit maxAgeSec for cached usage. Include it to request background checks of stale non-token accounts.',
    query: ProviderUsageWireQuerySchema,
  })
  async get(@Query() query: unknown): Promise<ProviderUsageResponse> {
    const { projectId, maxAgeSec } = ProviderUsageQuerySchema.parse(query);
    return this.usage.getProjectUsage(projectId, maxAgeSec);
  }
}
