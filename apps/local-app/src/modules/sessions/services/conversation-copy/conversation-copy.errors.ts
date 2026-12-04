import { ConflictError } from '../../../../common/errors/error-types';
import type { RunningLineageSession } from '../../../storage/sessions/session-row.store';

export function savePointsUnsupportedProvider(): ConflictError {
  return new ConflictError('The session provider does not support save points', {
    code: 'SAVE_POINTS_UNSUPPORTED_PROVIDER',
  });
}

export function savePointNotOfSession(): ConflictError {
  return new ConflictError('The save point does not belong to this session', {
    code: 'SAVE_POINT_NOT_OF_SESSION',
  });
}

export function providerSettingsChanged(): ConflictError {
  return new ConflictError('Provider settings changed during the session operation', {
    code: 'PROVIDER_SETTINGS_CHANGED',
  });
}

export function savePointsTeamMember(): ConflictError {
  return new ConflictError('Save points are unavailable for team members', {
    code: 'SAVE_POINTS_TEAM_MEMBER',
  });
}

/** A replacement was confirmed for a session that is no longer the agent's running session. */
export function runningSessionChanged(): ConflictError {
  return new ConflictError('The running session changed', { code: 'RUNNING_SESSION_CHANGED' });
}

/** The agent runs a session, so the request cannot set another one running. */
export function agentSessionRunning(replacing: boolean): ConflictError {
  if (replacing) return runningSessionChanged();
  return new ConflictError('Agent already has a running session', {
    code: 'INVALID_SESSION_STATE',
  });
}

/** A running row shares an id of the identity set the request would set running. */
export function sessionLineageRunning(running: RunningLineageSession): ConflictError {
  const agent = running.agentName ?? running.agentId ?? 'unknown';
  return new ConflictError(`A related session is running on agent "${agent}"`, {
    code: 'SESSION_LINEAGE_RUNNING',
    sessionId: running.sessionId,
    agentId: running.agentId,
    agentName: running.agentName,
  });
}

/** The session is not stopped or failed, so restore and roll back cannot set it running. */
export function sessionNotRestorable(): ConflictError {
  return new ConflictError('Session is not in a restorable state', {
    code: 'INVALID_SESSION_STATE',
  });
}

/** The session runs on another agent: that agent holds its lease. */
export function sessionRunningOnOtherAgent(agentId: string | null): ConflictError {
  return new ConflictError('The session is running on another agent', {
    code: 'SESSION_RUNNING_ON_OTHER_AGENT',
    agentId,
  });
}

/** The agent's running session, which must be the confirmed replacement when there is one. */
export function expectedReplacement(
  sessions: { getActiveSessionForAgent(agentId: string): { id: string } | null },
  agentId: string,
  expectedSessionId: string | undefined,
): string | null {
  const running = sessions.getActiveSessionForAgent(agentId);
  if (running && running.id !== expectedSessionId) throw runningSessionChanged();
  return running?.id ?? null;
}

/** The session belongs to another agent than the one the request expected or locked. */
export function sessionOwnerChanged(): ConflictError {
  return new ConflictError('The session belongs to another agent', {
    code: 'SESSION_OWNER_CHANGED',
  });
}

export function sessionNotRunning(): ConflictError {
  return new ConflictError('The session is not running', { code: 'SESSION_NOT_RUNNING' });
}

export function sessionBusy(): ConflictError {
  return new ConflictError('The session is busy', { code: 'SESSION_BUSY' });
}
