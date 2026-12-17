import { ConflictError, ForbiddenError } from '../../../common/errors/error-types';

export class AgentNameConflictError extends ConflictError {
  static readonly code = 'AGENT_NAME_EXISTS';

  constructor(agentName: string) {
    super(`An agent named "${agentName}" already exists in this project`, {
      code: AgentNameConflictError.code,
      agentName,
    });
  }
}

export class AgentHasRunningSessionsError extends ConflictError {
  static readonly code = 'AGENT_HAS_RUNNING_SESSIONS';

  constructor(agentId: string, runningSessions: number) {
    super(
      `Cannot delete agent: ${runningSessions} active session(s) are still running. Please terminate the active sessions first.`,
      { code: AgentHasRunningSessionsError.code, agentId, runningSessions },
    );
  }
}

/**
 * The error for an agent that a request names outside the project of that request. A body field
 * that refers to an agent of another project, such as a team member, stays a validation error.
 */
export function agentProjectMismatch(
  agentId: string,
  projectId: string,
  message = 'Agent does not belong to the requested project',
): ForbiddenError {
  return new ForbiddenError(message, { code: 'AGENT_PROJECT_MISMATCH', agentId, projectId });
}

export function profileProjectMismatch(profileId: string, projectId: string): ForbiddenError {
  return new ForbiddenError('Agent profile does not belong to the project', {
    code: 'PROFILE_PROJECT_MISMATCH',
    profileId,
    projectId,
  });
}
