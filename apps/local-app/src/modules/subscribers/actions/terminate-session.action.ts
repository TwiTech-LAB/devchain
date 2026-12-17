import {
  isInTrackScope,
  trackScopeFor,
  type SingleTrackScope,
} from '../../storage/models/track-scope';
import type { Agent } from '../../storage/models/domain.models';
import type { SessionDto } from '../../sessions/dtos/sessions.dto';
import type { ActionContext, ActionDefinition, ActionResult } from './action.interface';
import { resolveFamilyAgentTargets } from './family-agent-targets';
import {
  STATUS_GUARD_INPUT_NAME,
  describeUnknownLabels,
  resolveStatusGuard,
  skippedResult,
  statusGuardInput,
} from './epic-status-guard';

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Result data returned by the TerminateSession action.
 */
export interface TerminateSessionResultData {
  /** How the target session was resolved */
  resolvedBy: 'event' | 'agentName';
  /** ID of the terminated session */
  sessionId: string;
  /** ID of the agent that owned the terminated session */
  resolvedAgentId: string;
  /** Session status observed before termination was requested */
  previousStatus: SessionDto['status'];
}

export interface TerminateSessionFamilyTargetResult {
  id: string;
  name: string;
}

export interface TerminateSessionFamilyTermination extends TerminateSessionFamilyTargetResult {
  sessionId: string;
  previousStatus: SessionDto['status'];
}

export interface TerminateSessionFamilyFailure extends TerminateSessionFamilyTermination {
  error: string;
}

export interface TerminateSessionFamilyResultData {
  resolvedBy: 'familySlug';
  matched: TerminateSessionFamilyTargetResult[];
  terminated: TerminateSessionFamilyTermination[];
  inactive: TerminateSessionFamilyTargetResult[];
  failed: TerminateSessionFamilyFailure[];
}

type TerminateSessionTargetMode = TerminateSessionResultData['resolvedBy'] | 'familySlug';

export const BUSY_GUARD_INPUT_NAME = 'skipWhileAgentsBusy';

/** A target session that blocked termination while the busy guard was on. */
export interface TerminateSessionBusyTarget {
  agentId: string;
  /** Null on the event path, which does not load the agent. */
  name: string | null;
  sessionId: string;
  /** Null when the session has reported no activity yet. */
  activityState: 'busy' | null;
}

/** The subscriber dialog stores a checkbox as the string 'true' or 'false'. */
function isBusyGuardOn(raw: unknown): boolean {
  return raw === true || (typeof raw === 'string' && raw.trim().toLowerCase() === 'true');
}

/** A running session blocks unless it reports idle; a stopped one has no work to lose. */
function toBusyTarget(
  session: SessionDto,
  agentId: string,
  name: string | null,
): TerminateSessionBusyTarget | null {
  if (session.status !== 'running' || session.activityState === 'idle') return null;
  return {
    agentId,
    name,
    sessionId: session.id,
    activityState: session.activityState === 'busy' ? 'busy' : null,
  };
}

function describeBusyTarget(target: TerminateSessionBusyTarget): string {
  const agent =
    target.name === null ? `[${target.agentId}]` : `"${target.name}" [${target.agentId}]`;
  return `${agent} session ${target.sessionId} (${target.activityState ?? 'unknown'})`;
}

function busySkippedResult(busy: TerminateSessionBusyTarget[]): ActionResult {
  return {
    success: true,
    message: `Skipped: ${busy.length} target agent(s) not idle: ${busy.map(describeBusyTarget).join(', ')}`,
    data: { skipped: true, busy },
    retryable: false,
    skipReason: 'busy',
    skipCount: busy.length,
  };
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function describeTarget(target: TerminateSessionFamilyTargetResult): string {
  return `"${target.name}" [${target.id}]`;
}

function describeTargets(targets: TerminateSessionFamilyTargetResult[]): string {
  return targets.length > 0 ? targets.map(describeTarget).join(', ') : 'none';
}

function describeFamilyResult(data: TerminateSessionFamilyResultData): string {
  const failed =
    data.failed.length > 0
      ? data.failed
          .map(
            (target) => `${describeTarget(target)} session ${target.sessionId} — ${target.error}`,
          )
          .join(', ')
      : 'none';
  return `Matched (${data.matched.length}): ${describeTargets(data.matched)}; Terminated (${data.terminated.length}): ${describeTargets(data.terminated)}; Inactive (${data.inactive.length}): ${describeTargets(data.inactive)}; Failed (${data.failed.length}): ${failed}`;
}

function getTargetMode(agentName: string, familySlug: string): TerminateSessionTargetMode {
  if (agentName) return 'agentName';
  if (familySlug) return 'familySlug';
  return 'event';
}

async function terminateFamilySessions(
  context: ActionContext,
  familySlug: string,
  trackScope: SingleTrackScope,
  skipWhileBusy: boolean,
): Promise<ActionResult> {
  const { sessionsService, storage, projectId, logger } = context;
  const targets = await resolveFamilyAgentTargets(storage, projectId, familySlug, trackScope);
  const data: TerminateSessionFamilyResultData = {
    resolvedBy: 'familySlug',
    matched: targets.map(({ id, name }) => ({ id, name })),
    terminated: [],
    inactive: [],
    failed: [],
  };

  if (targets.length === 0) {
    return {
      success: false,
      error: `${describeFamilyResult(data)}. No agents matched family slug "${familySlug}" in project ${projectId}`,
      data,
      retryable: false,
    };
  }

  const targetIds = new Set(targets.map((target) => target.id));
  const activeSessions = await sessionsService.listActiveSessions(projectId, targetIds);
  const sessionsByTarget = targets.map((target) => ({
    target,
    sessions: activeSessions
      .filter((session) => session.agentId === target.id)
      .sort((left, right) => compareText(left.id, right.id)),
  }));

  if (skipWhileBusy) {
    const busy = sessionsByTarget.flatMap(({ target, sessions }) =>
      sessions.flatMap((session) => toBusyTarget(session, target.id, target.name) ?? []),
    );
    if (busy.length > 0) {
      return busySkippedResult(busy);
    }
  }

  for (const { target, sessions } of sessionsByTarget) {
    if (sessions.length === 0) {
      data.inactive.push({ id: target.id, name: target.name });
      continue;
    }

    for (const session of sessions) {
      const result = {
        id: target.id,
        name: target.name,
        sessionId: session.id,
        previousStatus: session.status,
      };
      try {
        await sessionsService.terminateSession(
          session.id,
          { source: 'subscriber', reason: 'user-requested' },
          { expectedAgentId: target.id },
        );
        data.terminated.push(result);
      } catch (error) {
        data.failed.push({ ...result, error: getErrorMessage(error) });
      }
    }
  }

  const summary = describeFamilyResult(data);
  if (data.failed.length > 0) {
    logger.error({ projectId, data }, 'Family session termination completed with failures');
    return { success: false, error: summary, data, retryable: false };
  }

  logger.info({ projectId, data }, 'Family sessions terminated successfully');
  return { success: true, message: summary, data, retryable: false };
}

/**
 * TerminateSession Action
 * Terminates sessions inside the current project without deleting any agent.
 *
 * Target resolution order:
 * 1. inputs.agentName (optional override; resolved to that agent's active session within the project)
 * 2. inputs.familySlug (all matching profile-family agents in the project)
 * 3. context.sessionId (default: the session that triggered the event, validated against the project
 *    and the event's track)
 *
 * The event path accepts a session in any status; termination of an exact
 * session is idempotent. The agentName path requires a currently running
 * session, so the overall action is not idempotent when retried by name.
 *
 * With the busy guard on, one running target session that is not idle skips
 * the whole action before any termination, on every target path.
 */
export const terminateSessionAction: ActionDefinition = {
  type: 'terminate_session',
  name: 'Terminate Session',
  description:
    'Terminate project sessions by Agent Name, Profile Family Slug, or triggering event session, in that priority. Inactive family agents are reported without failure. Does not delete agents.',
  category: 'session',

  inputs: [
    {
      name: 'agentName',
      label: 'Agent Name (Override)',
      type: 'string',
      required: false,
      description:
        'Optional: terminate the active session of this named agent in the current project. Takes priority over Profile Family Slug. Leave both selectors empty to terminate the session that triggered the event.',
      placeholder: 'e.g., Coder',
    },
    {
      name: 'familySlug',
      label: 'Profile Family Slug',
      type: 'string',
      required: false,
      description:
        'Optional: terminate active sessions for every matching profile-family agent in the current project. Inactive agents are reported, not failed. Agent Name takes priority. Family failures are not automatically retried, even when Retry on error is enabled.',
      placeholder: 'e.g., engineering',
    },
    statusGuardInput,
    {
      name: BUSY_GUARD_INPUT_NAME,
      label: 'Skip while any target agent is busy',
      type: 'boolean',
      allowedSources: ['custom'],
      required: false,
      description:
        'Optional: when any target session is running and not idle, the action skips and terminates nothing. A session that has reported no activity yet counts as busy. A skipped run is not repeated later.',
    },
  ],

  execute: async (
    context: ActionContext,
    inputs: Record<string, unknown>,
  ): Promise<ActionResult> => {
    const { sessionsService, storage, projectId, sessionId: contextSessionId, logger } = context;
    const agentName = typeof inputs.agentName === 'string' ? inputs.agentName.trim() : '';
    const familySlug = typeof inputs.familySlug === 'string' ? inputs.familySlug.trim() : '';
    const targetMode = getTargetMode(agentName, familySlug);
    const skipWhileBusy = isBusyGuardOn(inputs[BUSY_GUARD_INPUT_NAME]);
    const trackScope = trackScopeFor(context.trackId);
    let targetSession: SessionDto;
    let targetName: string | null = null;

    try {
      const guard = await resolveStatusGuard(
        storage,
        projectId,
        trackScope,
        inputs[STATUS_GUARD_INPUT_NAME],
      );
      if (!guard.ok) {
        return {
          success: false,
          error: describeUnknownLabels(projectId, guard.unknownLabels),
          retryable: false,
        };
      }
      if (guard.blocking.length > 0) {
        return skippedResult(guard.blocking);
      }

      if (targetMode === 'agentName') {
        let agent: Agent;
        try {
          agent = await storage.getAgentByName(projectId, agentName, trackScope, {
            excludeDisabled: true,
          });
        } catch {
          return {
            success: false,
            error: `Agent not found: "${agentName}" in project ${projectId}`,
          };
        }

        if (agent.projectId !== projectId) {
          return {
            success: false,
            error: `Refusing to terminate session of agent from a different project (agentProjectId=${agent.projectId}, contextProjectId=${projectId})`,
          };
        }

        const activeSession = sessionsService.getActiveSessionForAgent(agent.id);
        if (!activeSession) {
          return {
            success: false,
            error: `Agent "${agentName}" [${agent.id}] has no active session`,
          };
        }
        targetSession = activeSession;
        targetName = agent.name;
        logger.debug(
          { agentName, sessionId: activeSession.id },
          'Resolved active session by agent name',
        );
      } else if (targetMode === 'familySlug') {
        const familyResult = await terminateFamilySessions(
          context,
          familySlug,
          trackScope,
          skipWhileBusy,
        );
        return familyResult;
      } else {
        if (!contextSessionId) {
          return {
            success: false,
            error: 'No session to terminate: event context has no sessionId',
          };
        }
        let eventSession: SessionDto & { agentId: string };
        try {
          eventSession = await sessionsService.validateSessionInProject(
            contextSessionId,
            projectId,
          );
        } catch (error) {
          return {
            success: false,
            error: `Event session rejected: ${getErrorMessage(error)}`,
          };
        }
        const owner = await storage.getAgent(eventSession.agentId);
        if (!isInTrackScope(owner.trackId, trackScope)) {
          return {
            success: false,
            error: `Refusing to terminate event session of an agent in a different track (agentTrackId=${owner.trackId ?? 'main'}, contextTrackId=${context.trackId ?? 'main'})`,
            retryable: false,
          };
        }
        targetSession = eventSession;
      }

      const { id: sessionId, agentId, status: previousStatus } = targetSession;
      const resolvedAgentId = agentId!;
      const busyTarget = skipWhileBusy
        ? toBusyTarget(targetSession, resolvedAgentId, targetName)
        : null;
      if (busyTarget) {
        return busySkippedResult([busyTarget]);
      }
      // Bound to the owner whose track was checked: a session that changed owner since is not stopped.
      await sessionsService.terminateSession(
        sessionId,
        { source: 'subscriber', reason: 'user-requested' },
        { expectedAgentId: resolvedAgentId },
      );

      const resultData: TerminateSessionResultData = {
        resolvedBy: targetMode,
        sessionId,
        resolvedAgentId,
        previousStatus,
      };

      logger.info(
        {
          sessionId,
          resolvedAgentId,
          resolvedBy: targetMode,
          previousStatus,
        },
        'Session terminated successfully',
      );

      return {
        success: true,
        message: `Session ${sessionId} terminated (previous status: ${previousStatus})`,
        data: resultData,
      };
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      logger.error({ resolvedBy: targetMode, error: errorMessage }, 'Failed to terminate session');

      return {
        success: false,
        error: `Failed to terminate session: ${errorMessage}`,
        ...(targetMode === 'familySlug' ? { retryable: false } : {}),
      };
    }
  },
};
