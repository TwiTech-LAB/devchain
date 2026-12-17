import type { LiveQuestion } from '@devchain/shared';
import { AppError } from '../../../../common/errors/error-types';
import type { QuestionCaller, QuestionsService } from '../../../questions/questions.service';
import type {
  AskUserParams,
  McpResponse,
  QuestionResolveParams,
  QuestionStatusParams,
} from '../../dtos/mcp.dto';
import type { McpBindingRuntime } from '../../tool-descriptors/binding-types';
import { requireProject } from '../utils/require-project';

export type QuestionToolContext = Pick<
  McpBindingRuntime,
  'questionsService' | 'terminals' | 'resolveSessionContext'
>;

async function forRequester(
  ctx: QuestionToolContext,
  sessionId: string,
  run: (service: QuestionsService, caller: QuestionCaller) => Promise<LiveQuestion>,
): Promise<McpResponse> {
  // Resolution may await project and track reads. A same-ID restore in between
  // must not let an old ask create a new request on the replacement terminal.
  const { terminals, questionsService } = ctx;
  const id =
    sessionId.length === 36
      ? sessionId
      : terminals?.list().find((candidate) => candidate.startsWith(sessionId));
  const terminal = id && terminals?.get(id);
  const required = requireProject(await ctx.resolveSessionContext(sessionId));
  if (!('project' in required)) return required;
  const { sessionContext: context, project } = required;
  if (context.type !== 'agent' || !context.agent)
    return {
      success: false,
      error: { code: 'AGENT_CONTEXT_REQUIRED', message: 'A running agent session is required.' },
    };
  if (!questionsService || !terminals)
    return {
      success: false,
      error: { code: 'SERVICE_UNAVAILABLE', message: 'Questions require the full app.' },
    };
  const { agent, session } = context;
  if (
    !terminal ||
    terminal !== terminals.get(session.id) ||
    terminal.disposedSignal.aborted ||
    session.status !== 'running' ||
    session.agentId !== agent.id ||
    agent.projectId !== project.id
  )
    return {
      success: false,
      error: {
        code: 'INVALID_SESSION_BINDING',
        message: 'Use the current agent session ID for this question.',
      },
    };
  try {
    const data = await run(questionsService, {
      projectId: project.id,
      trackId: agent.trackId,
      agentId: agent.id,
      sessionId: session.id,
      startedAt: session.startedAt,
    });
    return { success: true, data };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      success: false,
      error: { code: error.code.toUpperCase(), message: error.message, data: error.details },
    };
  }
}

export function handleAskUser(ctx: QuestionToolContext, params: unknown) {
  const { sessionId, ...input } = params as AskUserParams;
  return forRequester(ctx, sessionId, (service, caller) => service.ask(caller, input));
}

export function handleQuestionStatus(ctx: QuestionToolContext, params: unknown) {
  const { sessionId, requestId } = params as QuestionStatusParams;
  return forRequester(ctx, sessionId, (service, caller) => service.status(caller, requestId));
}

export function handleQuestionResolve(ctx: QuestionToolContext, params: unknown) {
  const { sessionId, requestId, ...input } = params as QuestionResolveParams;
  return forRequester(ctx, sessionId, (service, caller) =>
    service.resolve(caller, requestId, input),
  );
}
