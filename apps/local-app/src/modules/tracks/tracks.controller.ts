import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiContract } from '../../common/http/api-contract';
import { TracksService } from './tracks.service';

const id = z.string().uuid();
const projectBody = z.object({ projectId: id }).strict();
const launch = z.enum(['owner', 'all', 'none']).default('none');
const limit = z.coerce.number().int().min(1).max(100);
const offset = z.coerce.number().int().min(0);
const listQuery = projectBody.extend({
  limit: limit.default(100),
  offset: offset.default(0),
});
const listWireQuery = projectBody.extend({
  limit: z.union([z.string(), limit]).optional(),
  offset: z.union([z.string(), offset]).optional(),
});
const createBody = projectBody.extend({
  name: z.string().trim().min(1),
  baseBranch: z.string().trim().min(1).optional(),
  launch,
});
const forkSource = projectBody.extend({ sourceSessionId: id, expectedAgentId: id });
const forkBody = forkSource.extend({
  name: createBody.shape.name,
  baseBranch: createBody.shape.baseBranch,
  requestId: id,
});
const mergeBody = projectBody.extend({
  expectedHead: z
    .string()
    .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
    .transform((sha) => sha.toLowerCase()),
  removeAfterMerge: z.boolean().default(false),
});
const retryBody = projectBody.extend({ launch });
const removeQuery = projectBody.extend({
  discard: z
    .union([z.boolean(), z.enum(['0', '1', 'true', 'false'])])
    .transform((value) => value === true || value === '1' || value === 'true')
    .default(false),
});

@Controller('api/tracks')
export class TracksController {
  constructor(private readonly tracks: TracksService) {}

  @Get()
  @ApiContract({
    id: 'tracks.list',
    summary: 'List project tracks and their local checkout state.',
    routing: 'project',
    effect: 'read',
    query: listWireQuery,
  })
  list(@Query() query: unknown) {
    const { projectId, limit, offset } = listQuery.parse(query);
    return this.tracks.list(projectId, limit, offset);
  }

  @Get('main-status')
  @ApiContract({
    id: 'tracks.get-main-status',
    summary: 'Read local Git counts for Main in a project.',
    routing: 'project',
    effect: 'read',
    query: projectBody,
  })
  getMainStatus(@Query() query: unknown) {
    return this.tracks.getMainStatus(projectBody.parse(query).projectId);
  }

  @Get('epic-summary')
  @ApiContract({
    id: 'tracks.list-epic-summary',
    summary: 'List non-archived top-level epics and child progress across Main and all tracks.',
    routing: 'project',
    effect: 'read',
    query: projectBody,
  })
  listEpicSummary(@Query() query: unknown) {
    return this.tracks.listEpicSummary(projectBody.parse(query).projectId);
  }

  @Post()
  @ApiContract({
    id: 'tracks.create',
    summary: 'Create a track checkout and clone Main’s agents and teams.',
    routing: 'project',
    effect: 'write',
    body: createBody,
  })
  create(@Body() body: unknown) {
    const { projectId, ...options } = createBody.parse(body);
    return this.tracks.create(projectId, options);
  }

  @Get('fork-session/availability')
  @ApiContract({
    id: 'tracks.get-fork-availability',
    summary: 'Check whether a live Main session can be forked into a new track.',
    routing: 'project',
    effect: 'read',
    query: forkSource,
  })
  forkAvailability(@Query() query: unknown) {
    return this.tracks.forkAvailability(forkSource.parse(query));
  }

  @Post('fork-session')
  @ApiContract({
    id: 'tracks.fork-session',
    summary: 'Continue a live Main conversation in an independent new track.',
    routing: 'project',
    effect: 'write',
    body: forkBody,
  })
  forkSession(@Body() body: unknown) {
    return this.tracks.forkSession(forkBody.parse(body));
  }

  @Post(':id/merge')
  @HttpCode(200)
  @ApiContract({
    id: 'tracks.apply-merge',
    summary: 'Update a track from its base and fast-forward the project root.',
    routing: 'project',
    effect: ({ body }) =>
      (body as { removeAfterMerge?: boolean } | undefined)?.removeAfterMerge
        ? 'destructive'
        : 'write',
    body: mergeBody,
  })
  merge(@Param('id') trackId: string, @Body() body: unknown) {
    const { projectId, expectedHead, removeAfterMerge } = mergeBody.parse(body);
    return this.tracks.merge(projectId, id.parse(trackId), expectedHead, removeAfterMerge);
  }

  @Post(':id/conflict-brief')
  @HttpCode(200)
  @ApiContract({
    id: 'tracks.send-conflict-brief',
    summary: 'Send the track owner a merge conflict brief.',
    routing: 'project',
    effect: 'write',
    body: projectBody,
  })
  sendConflictBrief(@Param('id') trackId: string, @Body() body: unknown) {
    return this.tracks.sendConflictBrief(projectBody.parse(body).projectId, id.parse(trackId));
  }

  @Post(':id/restore')
  @HttpCode(200)
  @ApiContract({
    id: 'tracks.restore',
    summary: 'Restore a missing local track checkout from its branch.',
    routing: 'project',
    effect: 'write',
    body: projectBody,
  })
  restore(@Param('id') trackId: string, @Body() body: unknown) {
    return this.tracks.restore(projectBody.parse(body).projectId, id.parse(trackId));
  }

  @Post(':id/retry')
  @HttpCode(200)
  @ApiContract({
    id: 'tracks.retry',
    summary: 'Resume interrupted track creation or removal.',
    routing: 'project',
    effect: 'destructive',
    body: retryBody,
  })
  retry(@Param('id') trackId: string, @Body() body: unknown) {
    const { projectId, launch: option } = retryBody.parse(body);
    return this.tracks.retry(projectId, id.parse(trackId), option);
  }

  @Delete(':id')
  @ApiContract({
    id: 'tracks.delete',
    summary: 'Remove a track and its agents, teams, sessions and checkout.',
    description:
      'The branch is kept and the track’s epics move to Main. Set discard to approve deleting uncommitted changes and local env copies.',
    routing: 'project',
    effect: 'destructive',
    query: removeQuery,
  })
  remove(@Param('id') trackId: string, @Query() query: unknown) {
    const { projectId, discard } = removeQuery.parse(query);
    return this.tracks.remove(projectId, id.parse(trackId), discard);
  }
}
