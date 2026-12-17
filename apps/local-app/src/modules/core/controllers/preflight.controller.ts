import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { Controller, Get, ParseUUIDPipe, Query } from '@nestjs/common';
import { PreflightService, PreflightResult } from '../services/preflight.service';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('PreflightController');

const PreflightWireQuerySchema = z.object({
  projectPath: z.string().optional(),
  projectId: z.string().uuid().optional(),
  trackId: z.string().uuid().optional(),
  all: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

/** The `all` query rule. The declared effect and the handler share it. */
function includesAllProviders(value: unknown): boolean {
  return ['1', 'true'].includes(String(value));
}

@Controller('api/preflight')
export class PreflightController {
  constructor(private readonly preflightService: PreflightService) {}

  @Get()
  @ApiContract({
    id: 'preflight.check',
    summary: 'Check provider setup and local requirements for starting sessions.',
    effect: ({ query }) =>
      (query?.projectPath || query?.projectId) && !includesAllProviders(query.all)
        ? 'write'
        : 'read',
    // Named project checks use the project root or track checkout on the owning backend.
    routing: 'instance',
    description:
      'Use projectId to check the project root and add trackId to check a track checkout. With a workspace, system checks can create its .devchain directory. Set all to 1 or true to check all providers and skip the system checks.',
    query: PreflightWireQuerySchema,
  })
  async runPreflightChecks(
    @Query('projectPath') projectPath?: string,
    @Query('all') all?: string,
    @Query('projectId', new ParseUUIDPipe({ optional: true })) projectId?: string,
    @Query('trackId', new ParseUUIDPipe({ optional: true })) trackId?: string,
  ): Promise<PreflightResult> {
    const includeAllProviders = includesAllProviders(all);
    logger.info({ projectPath, includeAllProviders }, 'GET /api/preflight');
    return this.preflightService.runChecks(projectPath, {
      includeAllProviders,
      projectId,
      trackId,
    });
  }
}
