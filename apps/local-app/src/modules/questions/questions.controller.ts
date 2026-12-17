import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { QuestionActionSchema, QuestionReadSchema, type LiveQuestion } from '@devchain/shared';
import type { FastifyRequest } from 'fastify';
import { ApiContract, ApiExcluded } from '../../common/http/api-contract';
import { isOperatorRequest } from '../../common/http/operator-request';
import { QuestionsService, type QuestionActor } from './questions.service';

function actor(request: FastifyRequest): QuestionActor {
  return isOperatorRequest(request) ? 'Operator' : 'User';
}

@ApiTags('Questions')
@Controller('api/projects/:projectId/questions')
export class QuestionsController {
  constructor(private readonly questions: QuestionsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiContract({
    id: 'questions.list',
    summary: 'List open questions across the project’s active tracks and Main.',
    effect: 'read',
    routing: 'project',
  })
  @ApiOperation({ summary: 'List open project questions' })
  @ApiResponse({
    status: 200,
    description: 'Current questions and permitted actions for this caller',
  })
  list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Req() request: FastifyRequest,
  ): Promise<{ items: LiveQuestion[] }> {
    return this.questions.list(projectId, actor(request));
  }

  @Get(':requestId')
  @Header('Cache-Control', 'no-store')
  @ApiContract({
    id: 'questions.get',
    summary: 'Check a question, its decision and delivery status before retrying.',
    effect: 'read',
    routing: 'project',
  })
  @ApiOperation({ summary: 'Read a question for the lifetime of its requesting session' })
  @ApiResponse({
    status: 200,
    description: 'The live question, including an attributed result if answered',
  })
  get(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Req() request: FastifyRequest,
  ): Promise<LiveQuestion> {
    return this.questions.get(projectId, requestId, actor(request));
  }

  @Post(':requestId/read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiExcluded({
    reason: 'human-only',
    note: 'Only a person viewing a question can mark it read.',
  })
  @ApiOperation({ summary: 'Mark an open question as read' })
  @ApiResponse({ status: 200, description: 'First read time in milliseconds since the epoch' })
  markRead(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): { readAt: number } {
    if (isOperatorRequest(request)) throw new ForbiddenException('Human viewer required');
    return this.questions.markRead(
      { projectId, requestId, ...QuestionReadSchema.parse(body) },
      'web',
    );
  }

  @Post(':requestId/action')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiContract({
    id: 'questions.apply-action',
    summary: 'Answer one question explicitly delegated by the user.',
    description:
      'Operators can use only answer when listed in actions. Copy sessionId, runId and revision from the question. Use a unique actionKey and either choiceId or text. Check questions.get after an interrupted request. Never replay an answer automatically.',
    effect: 'write',
    routing: 'project',
    body: QuestionActionSchema,
  })
  @ApiOperation({ summary: 'Apply one permitted action to a question revision' })
  @ApiResponse({ status: 200, description: 'Authoritative decision and notification state' })
  act(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Req() request: FastifyRequest,
    @Body() body: unknown,
  ): Promise<LiveQuestion> {
    return this.questions.act(
      projectId,
      requestId,
      actor(request),
      QuestionActionSchema.parse(body),
    );
  }
}
