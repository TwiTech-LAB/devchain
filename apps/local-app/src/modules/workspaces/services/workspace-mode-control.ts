export const WORKSPACE_MODE_CHANGED_EVENT = 'workspace.mode.changed';

export interface WorkspaceModeSnapshot {
  readonly multiWorkspaceMode: boolean;
  readonly failClosedPending: boolean;
}

/** Single-workspace mode. A switch that is still pending counts as multi-workspace. */
export function isSingleWorkspace(mode: WorkspaceModeSnapshot): boolean {
  return !mode.multiWorkspaceMode && !mode.failClosedPending;
}

export type WorkspaceModeCleanupHook = () => void | Promise<void>;
