import { NotFoundError } from '../../../../common/errors/error-types';
import type { EpicOperationContext } from '../../../epics/services/epics.service';
import type { EpicStorage } from '../../../storage/interfaces/storage.interface';
import type { Epic } from '../../../storage/models/domain.models';
import type {
  AgentSessionContext,
  GuestSessionContext,
  McpResponse,
  SessionContext,
} from '../../dtos/mcp.dto';
import { resolveEpicId } from './resolve-epic-id';
import { getSessionTrackId, getSessionTrackScope, inSessionTrack } from './session-context-helpers';

export function epicNotFound(epicId: string): McpResponse {
  return {
    success: false,
    error: { code: 'EPIC_NOT_FOUND', message: `Epic ${epicId} was not found.` },
  };
}

/** Loads the epic at `epicAddress` when it is in the project and in the caller's track. */
export async function loadEpicInSession(
  ctx: { storage: EpicStorage },
  projectId: string,
  epicAddress: string,
  sessionContext: SessionContext,
): Promise<{ epic: Epic } | McpResponse> {
  const resolved = await resolveEpicId(
    ctx.storage,
    projectId,
    epicAddress,
    getSessionTrackScope(sessionContext),
  );
  if (!resolved.success) return resolved;
  const epicId = (resolved.data as { epicId: string }).epicId;
  try {
    const epic = await ctx.storage.getEpic(epicId);
    if (epic.projectId !== projectId || !inSessionTrack(epic, sessionContext)) {
      throw new NotFoundError('Epic');
    }
    return { epic };
  } catch (error) {
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    throw error;
  }
}

/** The resolved running session of an agent caller; a guest has none. */
export function callerSessionId(sessionCtx: SessionContext): string | undefined {
  return sessionCtx.type === 'agent' ? sessionCtx.session.id : undefined;
}

/** The actor, session and track of the caller, for an epic operation. */
export function epicOperationContext(sessionCtx: SessionContext): EpicOperationContext {
  const actor =
    sessionCtx.type === 'agent'
      ? { type: 'agent' as const, id: (sessionCtx as AgentSessionContext).agent!.id }
      : sessionCtx.type === 'guest'
        ? { type: 'guest' as const, id: (sessionCtx as GuestSessionContext).guest!.id }
        : null;
  const sessionId = callerSessionId(sessionCtx);
  return { actor, trackId: getSessionTrackId(sessionCtx), ...(sessionId && { sessionId }) };
}
