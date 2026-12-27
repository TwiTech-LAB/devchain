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
import { PromptNotClearError } from '../../terminal/services/terminal-io/delivery';
import {
  PROMPT_OPEN_MESSAGE,
  refuseKey,
  type GuardedKeyRequest,
  type GuardedKeyResult,
} from '../../terminal/services/terminal-io/guarded-key';
import {
  isKeyPadKey,
  TerminalKeyInputFacade,
} from '../../terminal/services/terminal-key-input/terminal-key-input.facade';
import { TerminalSessionRegistry } from '../../terminal/services/terminal-session/terminal-session-registry';
import { isBaseKey } from '../../terminal/utils/terminal-keys';
import {
  ActiveSessionLookup,
  assertSessionInProject,
} from '../services/active-session-lookup.service';
import { AgentReportStore, type AgentReport } from '../services/agent-report.store';

const SessionProjectSchema = z.object({ projectId: z.string().min(1) });

const FinalResponseQuerySchema = SessionProjectSchema.extend({
  reportId: z.string().uuid().describe('Exact reportId from projects.get-progress agentReports.'),
});

const SCREEN_TOKEN_DESCRIPTION = 'screenToken of the latest sessions.get-screen or key answer';

const SendKeySchema = SessionProjectSchema.extend({
  key: z
    .string()
    .describe(
      'Up, Down, Left, Right, Enter, Escape, Tab, a digit from 0 to 9, Home, End, PageUp, ' +
        'PageDown, F1 to F12, Backspace, Delete, Insert, Space, or a letter from a to z ' +
        '(only with ctrl or alt)',
    ),
  modifiers: z
    .object({
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      shift: z.boolean().optional(),
    })
    .strict()
    .optional(),
  screenToken: z.string().optional().describe(SCREEN_TOKEN_DESCRIPTION),
  allowScreenChange: z
    .boolean()
    .optional()
    .describe('Arrows, Home, End, PageUp and PageDown only: send also when the screen changed'),
});

const SendControlKeySchema = SessionProjectSchema.extend({
  key: z.enum(['ctrl+c', 'ctrl+d']),
  screenToken: z.string().describe(SCREEN_TOKEN_DESCRIPTION),
});

const SEND_KEY_RULES =
  'Read the screen with sessions.get-screen, send one key with its screenToken, read the ' +
  'answer, then decide again. Check outcome: status 200 alone says nothing, and written does ' +
  'not say that the agent acted. Never repeat an unconfirmed key blindly, nor Escape or ' +
  'another closing key on an unchanged screen: it can hit what is below. Ask the user. Routine ' +
  'navigation that can be undone needs no question. Ask the user first for what cannot be ' +
  'undone, purchases, credentials, a change of the permission mode and each unclear prompt. ' +
  'Only the user confirms a menu that starts a plan, gives a permission, trusts something or ' +
  'changes a limit, also when DevChain does not refuse the key or keys were allowed in ' +
  'general. In doubt, tell the user. On prompt_open (409 PROMPT_OPEN) the agent waits for an ' +
  'answer: tell the user. Some menus still take arrows, Home, End, PageUp and PageDown. Leave ' +
  'no open menu, digit or recalled prompt, or automatic messages keep waiting. Your own ' +
  'agents.send-message does not wait and ends with Enter, so leave the prompt clear before it. ' +
  'DevChain can refuse it with PROMPT_NOT_CLEAR (scoped OAuth: access denied), but cannot ' +
  'check the prompt of every provider. If the agent waits, tell the user, else clear the ' +
  'prompt or tell them. Then send with a new clientMessageId or none. notice sending after an ' +
  'answer: it is stored, do not resend. Modifiers, allowScreenChange and keys beyond Up, Down, ' +
  'Left, Right, Enter, Escape, Tab and digits need screenToken.';

const SEND_CONTROL_KEY_RULES =
  'Ctrl+C can stop the present turn, and twice it can end the agent. Ctrl+D can end the agent. ' +
  'Use only when the user asked for this key on this session. Escape or sessions.terminate is ' +
  'often the better way. Read the screen first and send its screenToken. Check outcome, and ' +
  'never repeat a key blindly or on an unchanged screen.';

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
  /** Absent when the visible screen could not be read for a key. */
  screenToken?: string;
}

interface ScreenTokenRequired {
  outcome: 'refused';
  reason: 'screen_token_required';
  message: string;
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
    summary: 'Send a key or a key combination to a running session.',
    description: SEND_KEY_RULES,
    effect: 'write',
    routing: 'project',
    body: SendKeySchema,
  })
  @ApiOperation({ summary: 'Send a key or a key combination to a running session' })
  @ApiResponse({ status: 200, description: 'Key accepted, or the outcome of a guarded key' })
  async sendKey(
    @Param('id') sessionId: string,
    @Body() body: unknown,
  ): Promise<{ ok: true } | GuardedKeyResult | ScreenTokenRequired> {
    const { projectId, key, modifiers, screenToken, allowScreenChange } = SendKeySchema.parse(body);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    if (screenToken !== undefined) {
      return this.sendGuardedKey(sessionId, { key, modifiers, screenToken, allowScreenChange });
    }

    const needsToken =
      allowScreenChange === true ||
      Object.values(modifiers ?? {}).includes(true) ||
      (isBaseKey(key) && !isKeyPadKey(key));
    if (needsToken) {
      return {
        outcome: 'refused',
        reason: 'screen_token_required',
        message: 'Read the screen with sessions.get-screen and send its screenToken with this key.',
      };
    }
    try {
      return await this.keyInput.sendKey(sessionId, key, { fromOperator: true });
    } catch (error) {
      if (!(error instanceof PromptNotClearError)) throw error;
      throw new AppError(PROMPT_OPEN_MESSAGE, 'PROMPT_OPEN', 409, { sessionId });
    }
  }

  @Post(':id/control-keys')
  @HttpCode(200)
  @ApiContract({
    id: 'sessions.send-control-key',
    summary: 'Send Ctrl+C or Ctrl+D to a running session. It can end the agent.',
    description: SEND_CONTROL_KEY_RULES,
    effect: 'destructive',
    routing: 'project',
    body: SendControlKeySchema,
  })
  @ApiOperation({ summary: 'Send Ctrl+C or Ctrl+D to a running session' })
  @ApiResponse({ status: 200, description: 'The outcome of the guarded key' })
  async sendControlKey(
    @Param('id') sessionId: string,
    @Body() body: unknown,
  ): Promise<GuardedKeyResult> {
    const { projectId, key, screenToken } = SendControlKeySchema.parse(body);
    await assertSessionInProject(this.activeSessions, sessionId, projectId);
    return this.sendGuardedKey(sessionId, {
      key: key === 'ctrl+c' ? 'c' : 'd',
      modifiers: { ctrl: true },
      group: 'control',
      screenToken,
    });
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
    description:
      'screenToken belongs to this reading. sessions.send-key needs it for a guarded key.',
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

    // The token is read before the scrollback: if the screen changes between, a key is refused.
    const reading = await this.terminalIO.readTokenScreen(session);
    let text = lines === 0 ? reading?.text : undefined;
    if (text === undefined) {
      const capture = await this.terminalIO.captureHistory(
        { name: session.tmuxSessionName },
        lines,
        false,
      );
      if (!capture.ok) {
        throw new AppError('Could not capture the terminal screen.', 'SCREEN_CAPTURE_FAILED', 502);
      }
      text = capture.output;
    }
    return {
      text,
      lines,
      capturedAt: new Date().toISOString(),
      screenToken: reading?.screenToken,
    };
  }

  private async sendGuardedKey(
    sessionId: string,
    request: GuardedKeyRequest,
  ): Promise<GuardedKeyResult> {
    const session = this.registry.get(sessionId);
    return session ? this.terminalIO.sendGuardedKey(session, request) : refuseKey('not_running');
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
