import { SessionRowStore } from '../../storage/sessions/session-row.store';
import { Injectable } from '@nestjs/common';
import { ForbiddenError, NotFoundError } from '../../../common/errors/error-types';
import type { ActiveSessionInfo } from '../../session-terminal-runtime/dtos/active-session-info.dto';

@Injectable()
export class ActiveSessionLookup {
  constructor(private readonly sessionRows: SessionRowStore) {}

  async getActiveSession(agentId: string, projectId: string): Promise<ActiveSessionInfo | null> {
    return this.sessionRows.getActiveSessionInfo(agentId, projectId);
  }

  /**
   * Resolve a session's owning project via `session → agent → project`,
   * regardless of session status (running OR ended) — ownership applies to
   * historical transcripts too. Returns null when the session does not exist.
   *
   * Used to enforce project scoping on session-ID-centric reads (e.g. mobile
   * chat transcript RPCs) so a caller cannot read another project's session by
   * guessing its id.
   */
  async getSessionProjectScope(
    sessionId: string,
  ): Promise<{ sessionId: string; agentId: string | null; projectId: string } | null> {
    return this.sessionRows.getSessionProjectScope(sessionId);
  }

  async listActiveSessions(projectId: string): Promise<ActiveSessionInfo[]> {
    return this.sessionRows.listActiveSessionInfos(projectId);
  }

  listRunningMainSessions(projectIds: readonly string[]) {
    return this.sessionRows.listRunningMainSessions(projectIds);
  }

  async listRunningProviderSessions(): Promise<
    Pick<ActiveSessionInfo, 'sessionId' | 'providerNameAtLaunch'>[]
  > {
    return this.sessionRows.listRunningProviderSessions();
  }
}

/** The error for a session that a request names outside the project of that request. */
export function sessionProjectMismatch(
  sessionId: string,
  projectId: string,
  message = 'Session does not belong to the requested project',
): ForbiddenError {
  return new ForbiddenError(message, { code: 'SESSION_PROJECT_MISMATCH', sessionId, projectId });
}

/**
 * Reject an unknown session with NotFoundError or a session owned by another
 * project with `sessionProjectMismatch`. Returns the scope of an accepted session.
 */
export async function assertSessionInProject(
  lookup: Pick<ActiveSessionLookup, 'getSessionProjectScope'>,
  sessionId: string,
  projectId: string,
) {
  const scope = await lookup.getSessionProjectScope(sessionId);
  if (!scope) throw new NotFoundError('Session', sessionId);
  if (scope.projectId !== projectId) throw sessionProjectMismatch(sessionId, projectId);
  return scope;
}
