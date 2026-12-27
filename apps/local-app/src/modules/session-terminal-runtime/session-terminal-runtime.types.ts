export interface SessionTerminalRuntimeDescriptor {
  readonly sessionId: string;
  readonly tmuxSessionName: string | null;
  readonly usesAlternateScreen: boolean;
}

export interface SessionTerminalStartupEntry {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
}
