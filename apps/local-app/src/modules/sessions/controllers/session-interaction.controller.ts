import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AppError } from '../../../common/errors/error-types';
import { ApiContract } from '../../../common/http/api-contract';
import {
  PendingAskUserQuestionService,
  toPendingAskUserQuestionItem,
  type PendingAskUserQuestionItem,
} from '../../hooks/services/pending-ask-user-question.service';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { TerminalKeyInputFacade } from '../../terminal/services/terminal-key-input/terminal-key-input.facade';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import {
  ActiveSessionLookup,
  assertSessionInProject,
} from '../services/active-session-lookup.service';
import { AgentReportStore, type AgentReport } from '../services/agent-report.store';

const SessionProjectSchema = z.object({ projectId: z.string().min(1) });

const FinalResponseQuerySchema = SessionProjectSchema.extend({
  reportId: z.string().uuid().describe('Exact reportId from projects.get-progress agentReports.'),
});

const SendKeySchema = SessionProjectSchema.extend({
  key: z.string().describe('Up, Down, Left, Right, Enter, Escape, Tab, or a digit from 0 to 9'),
});

const SCREEN_LINES_DESCRIPTION = 'Number of scrollback lines to include above the visible screen';
const ScreenQuerySchema = SessionProjectSchema.extend({
  lines: z.coerce.number().int().min(0).max(2000).default(0).describe(SCREEN_LINES_DESCRIPTION),
});
// Query values arrive as text. The handler coerces and validates the line count after dispatch.
const ScreenWireQuerySchema = ScreenQuerySchema.extend({
  lines: z
    .union([z.string(), ScreenQuerySchema.shape.lines.removeDefault()])
    .optional()
    .describe(SCREEN_LINES_DESCRIPTION),
});

interface SessionScreen {
  text: string;
  lines: number;
  capturedAt: string;
}

@ApiTags('Sessions')
@Controller('api/sessions')
export class SessionInteractionController {
  constructor(
    private readonly activeSessions: ActiveSessionLookup,
    private readonly reports: AgentReportStore,
    private readonly keyInput: TerminalKeyInputFacade,
    private readonly registry: TerminalSessionRegistry,
    private readonly terminalIO: TerminalIOService,
    private readonly pendingQuestions: PendingAskUserQuestionService,
  ) {}

  @Post(':id/keys')
  @HttpCode(200)
  @ApiContract({
    id: 'sessions.send-key',
    summary: 'Send a navigation key or a digit to a running session.',
    effect: 'write',
    routing: 'project',
    body: SendKeySchema,
  })
  @ApiOperation({ summary: 'Send a navigation key or a digit to a running session' })
  @ApiResponse({ status: 200, description: 'Key accepted' })
  async sendKey(@Param('id') sessionId: string, @Body() body: unknown): Promise<{ ok: true }> {
    const { projectId, key } = SendKeySchema.parse(body);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    return this.keyInput.sendKey(sessionId, key);
  }

  @Get(':id/final-response')
  @ApiContract({
    id: 'sessions.get-final-response',
    summary: 'Read one completed owner reply by sessionId and reportId from projects.get-progress.',
    effect: 'read',
    routing: 'project',
    query: FinalResponseQuerySchema,
  })
  @ApiOperation({ summary: 'Read a selected owner reply' })
  @ApiResponse({
    status: 200,
    description: 'Report identifiers, completion time and sanitized text',
  })
  async getFinalResponse(
    @Param('id') sessionId: string,
    @Query() query: unknown,
  ): Promise<AgentReport> {
    const { projectId, reportId } = FinalResponseQuerySchema.parse(query);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    const report = this.reports.get(projectId, sessionId, reportId);
    if (!report) throw new AppError('Owner report unavailable.', 'REPORT_NOT_FOUND', 404);
    return report;
  }

  @Get(':id/screen')
  @ApiContract({
    id: 'sessions.get-screen',
    summary: 'Capture the plain-text terminal screen, with optional scrollback.',
    effect: 'read',
    routing: 'project',
    query: ScreenWireQuerySchema,
  })
  @ApiOperation({ summary: 'Capture the plain-text terminal screen' })
  @ApiResponse({ status: 200, description: 'Screen text, scrollback limit, and capture time' })
  async getScreen(@Param('id') sessionId: string, @Query() query: unknown): Promise<SessionScreen> {
    const { projectId, lines } = ScreenQuerySchema.parse(query);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    const session = this.registry.get(sessionId);
    if (!session) {
      throw new AppError('No running terminal for this session.', 'SESSION_NOT_RUNNING', 409, {
        sessionId,
      });
    }

    const capture = await this.terminalIO.captureHistory(
      { name: session.tmuxSessionName },
      lines,
      false,
    );
    if (!capture.ok) {
      throw new AppError('Could not capture the terminal screen.', 'SCREEN_CAPTURE_FAILED', 502);
    }
    return { text: capture.output, lines, capturedAt: new Date().toISOString() };
  }

  @Get(':id/pending-questions')
  @ApiContract({
    id: 'sessions.list-pending-questions',
    summary: 'List the open questions for a session.',
    effect: 'read',
    routing: 'project',
    query: SessionProjectSchema,
  })
  @ApiOperation({ summary: 'List the open questions for a session' })
  @ApiResponse({ status: 200, description: 'The session’s non-expired pending questions' })
  async listPendingQuestions(
    @Param('id') sessionId: string,
    @Query() query: unknown,
  ): Promise<PendingAskUserQuestionItem[]> {
    const { projectId } = SessionProjectSchema.parse(query);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    return this.pendingQuestions.getBySession(sessionId).map(toPendingAskUserQuestionItem);
  }
}
