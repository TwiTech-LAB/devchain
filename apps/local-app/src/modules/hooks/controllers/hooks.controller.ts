import type { FastifyReply } from 'fastify';
import {
  QuestionAnswerHookSchema,
  type QuestionAnswerResponse,
} from '../dtos/ask-user-question.dto';
import { ApiExcluded } from '../../../common/http/api-contract';
import { Controller, Post, Body, Res, BadRequestException } from '@nestjs/common';
import { HooksService } from '../services/hooks.service';
import { HookEventSchema, type HookEventResponse } from '../dtos/hook-event.dto';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('HooksController');

@ApiExcluded({ reason: 'machine', note: 'Receives lifecycle events from provider hooks.' })
@Controller('api/hooks')
export class HooksController {
  constructor(private readonly hooksService: HooksService) {}

  @Post('question-answer')
  async questionAnswer(
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<QuestionAnswerResponse> {
    const parsed = QuestionAnswerHookSchema.safeParse(body);
    if (!parsed.success || reply.raw.destroyed) return {};
    // The request closes when its body is consumed, even while curl is still waiting.
    const stop = new AbortController();
    const close = () => stop.abort();
    reply.raw.once('close', close);
    try {
      return await this.hooksService.waitForAnswer(parsed.data, stop.signal);
    } finally {
      reply.raw.off('close', close);
    }
  }

  /**
   * POST /api/hooks/events
   * Receives hook payloads from the relay script.
   * Validates with Zod (strict mode), delegates to HooksService.
   */
  @Post('events')
  async receiveHookEvent(@Body() body: unknown): Promise<HookEventResponse> {
    logger.info('POST /api/hooks/events');

    const parseResult = HookEventSchema.safeParse(body);
    if (!parseResult.success) {
      throw new BadRequestException({
        message: 'Validation failed',
        errors: parseResult.error.errors,
      });
    }

    return this.hooksService.handleHookEvent(parseResult.data);
  }
}
