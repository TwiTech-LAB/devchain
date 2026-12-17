import type { McpResponse, SessionContext } from '../../dtos/mcp.dto';
import { trackScopeFor } from '../../../storage/models/track-scope';

type SessionResolvable = {
  resolveSessionContext?: (sessionId: string) => Promise<McpResponse>;
};

export function missingSessionResolver(): McpResponse {
  return {
    success: false,
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message:
        'Session resolution requires full app context (not available in standalone MCP mode)',
    },
  };
}

export async function resolveSessionContext(
  ctx: SessionResolvable,
  sessionId: string,
): Promise<McpResponse> {
  if (!ctx.resolveSessionContext) {
    return missingSessionResolver();
  }
  return ctx.resolveSessionContext(sessionId);
}

export function getActorFromContext(
  ctx: SessionContext,
): { id: string; name: string; projectId: string } | null {
  if (ctx.type === 'agent') {
    return ctx.agent;
  }
  if (ctx.type === 'guest') {
    return {
      id: ctx.guest.id,
      name: ctx.guest.name,
      projectId: ctx.guest.projectId,
    };
  }
  return null;
}

export function getSessionTrackId(ctx: SessionContext): string | null {
  return ctx.type === 'agent' ? (ctx.agent?.trackId ?? null) : null;
}

export function getSessionTrackScope(ctx: SessionContext) {
  return trackScopeFor(getSessionTrackId(ctx));
}

/** True when the record is in the caller's track. A record without a track is in Main. */
export function inSessionTrack(record: { trackId?: string | null }, ctx: SessionContext): boolean {
  return (record.trackId ?? null) === getSessionTrackId(ctx);
}
