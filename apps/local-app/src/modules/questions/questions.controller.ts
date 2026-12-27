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
import { isOperatorRequest, operatorRequestCaller } from '../../common/http/operator-request';
import { QuestionsService } from './questions.service';

function actor(request: FastifyRequest) {
  return operatorRequestCaller(request) ?? ('Web' as const);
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
  ): Promise<{ items: LiveQuestion[]; operatorAnswers?: LiveQuestion[] }> {
    return this.questions.list(projectId, actor(request));
  }

  @Get(':requestId')
  @Header('Cache-Control', 'no-store')
  @ApiContract({
    id: 'questions.get',
    summary: 'Check the current actions, decision and delivery status. Never replay an answer.',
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
    summary: 'Answer one routine question permitted for this connection.',
    description:
      'Read questions.get immediately before acting. Use only answer when listed in actions and the question is routine. If in doubt, tell the user. Copy sessionId, runId and revision from the question. Use a unique actionKey. Supply choiceId or text for one question. For Claude and OpenCode parts, supply one object per part in order with choiceIds from its options or text. Never answer permission prompts or critical, irreversible, personal, security, purchase or credential decisions. After OUTCOME_UNKNOWN, a lost reply or an uncertain result, check questions.get and tell the user. Never replay an answer.',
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
