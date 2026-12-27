import type { OperatorHeldAccess } from '../../modules/operator-mcp/operator-workspace-resources';

/** For a call that waits for nothing. Production code must always say what waits. */
export const nothingHeld = (): OperatorHeldAccess => ({ remoteIds: new Set(), code: false });
