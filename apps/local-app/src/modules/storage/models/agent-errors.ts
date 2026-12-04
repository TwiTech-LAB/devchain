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

export function profileProjectMismatch(profileId: string, projectId: string): ForbiddenError {
  return new ForbiddenError('Agent profile does not belong to the project', {
    code: 'PROFILE_PROJECT_MISMATCH',
    profileId,
    projectId,
  });
}
