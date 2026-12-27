import { Injectable } from '@nestjs/common';

export interface LaunchedProviderCli {
  readonly binPath: string;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The provider binary and environment that each running session started with. The environment can
 * hold credentials, so it stays in memory only and leaves with the session
 * (`SessionTerminalRuntimeService.releaseProviderArtifacts`).
 */
@Injectable()
export class LaunchedProviderCliStore {
  private readonly bySession = new Map<string, LaunchedProviderCli>();

  set(sessionId: string, cli: LaunchedProviderCli): void {
    this.bySession.set(sessionId, cli);
  }

  get(sessionId: string): LaunchedProviderCli | undefined {
    return this.bySession.get(sessionId);
  }

  delete(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
