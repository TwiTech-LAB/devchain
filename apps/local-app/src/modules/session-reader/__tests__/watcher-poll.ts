import type { TranscriptWatcherService } from '../services/transcript-watcher.service';

/** The in-flight refresh pass of one watched session (a private field of the watcher). */
export function activeRefreshOf(
  service: TranscriptWatcherService,
  sessionId: string,
): Promise<void> | undefined {
  const { watchers } = service as unknown as {
    watchers: Map<string, { activeRefresh?: Promise<void> }>;
  };
  return watchers.get(sessionId)?.activeRefresh;
}

/** Advance the poll and debounce timers, awaiting their real I/O refresh work. */
export async function advancePollCycle(
  service: TranscriptWatcherService,
  sessionId: string,
): Promise<void> {
  for (let round = 0; round < 2; round++) {
    jest.advanceTimersByTime(3000);
    await activeRefreshOf(service, sessionId);
    jest.advanceTimersByTime(200);
    await activeRefreshOf(service, sessionId);
  }
}
