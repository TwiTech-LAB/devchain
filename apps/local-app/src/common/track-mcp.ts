export const TRACK_MCP_ENV = 'DEVCHAIN_MCP_TRACK_ID';
export const TRACK_MCP_SESSION_HEADER = 'x-devchain-session-id';

export function trackMcpPath(trackId: string): string {
  return `/mcp/track/${encodeURIComponent(trackId)}`;
}
