import { createLogger } from '../../../common/logging/logger';
import type { FolderPair, FolderSide } from '../sync/folder-pair';

const logger = createLogger('ChangeBarrier');

/**
 * Waits until every item the source changed up to its recorded sequence has reached the
 * destination, or is one of the destination's failed items (those show in the file sync warning
 * and are never waited on). Global completion is not used: it never settles while the other
 * side keeps saving. See docs/git-coordinator.md (Home writes).
 */
export async function waitForChangeBarrier(options: {
  /** Folder id → the source's local Syncthing sequence after its scan. */
  sequences: Record<string, number>;
  /** Names the destination still needs from the source, of changes up to `sequence`. */
  needed: (folderId: string, sequence: number) => Promise<string[]>;
  pair: FolderPair;
  receiver: FolderSide;
  revertFolderId?: string;
  signal: AbortSignal;
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  // Syncthing reverts after it answers, so later polls only wait once a request was sent.
  let attempted = false;
  for (;;) {
    options.signal.throwIfAborted();
    const sibling = new AbortController();
    const stop = AbortSignal.any([options.signal, sibling.signal]);
    let firstError: unknown;
    // Stop new work on a folder failure and wait for any Revert already sent.
    const counts = await Promise.allSettled(
      Object.entries(options.sequences).map(async ([folderId, sequence]) => {
        try {
          stop.throwIfAborted();
          const needed = await options.needed(folderId, sequence);
          if (needed.length === 0) return 0;
          stop.throwIfAborted();
          const receiverStatus = await options.pair.status(options.receiver, folderId, {
            allErrors: true,
          });
          const failed = new Set((receiverStatus.fileErrors ?? []).map((error) => error.path));
          const pending = needed.filter((name) => !failed.has(name)).length;
          if (pending > 0 && !attempted && options.revertFolderId === folderId) {
            stop.throwIfAborted();
            try {
              await options.pair.revertReceiver(options.receiver, folderId, {
                receiverStatus,
                stop,
                onDispatch: () => {
                  attempted = true;
                  logger.warn(
                    { folderId },
                    'Reverting receive-only changes the change barrier waits on',
                  );
                },
              });
            } catch (error) {
              stop.throwIfAborted();
              logger.warn({ error, folderId }, 'Change barrier could not revert; still waiting');
            }
          }
          return pending;
        } catch (error) {
          if (!sibling.signal.aborted) {
            firstError = error;
            sibling.abort(error);
          }
          throw error;
        }
      }),
    );
    options.signal.throwIfAborted();
    if (sibling.signal.aborted) throw firstError;
    const pending = counts.reduce(
      (sum, count) => (count.status === 'fulfilled' ? sum + count.value : sum),
      0,
    );
    if (pending === 0) return;
    if (Date.now() >= deadline)
      throw new ChangeBarrierTimeoutError(`${pending} changed items have not arrived yet`);
    try {
      await options.sleep(options.pollMs);
    } catch (error) {
      options.signal.throwIfAborted();
      throw error;
    }
  }
}

export class ChangeBarrierTimeoutError extends Error {}

/**
 * Scans the folders in parallel and reads each one's local sequence after its scan. Returns once
 * every scan has ended; a failure is thrown in folder order.
 */
export async function scanSequences(
  files: {
    rescan(folderId: string): Promise<void>;
    status(folderId: string): Promise<{ sequence?: number }>;
  },
  folderIds: string[],
): Promise<Record<string, number | undefined>> {
  const scans = await Promise.allSettled(
    folderIds.map(async (folderId) => {
      await files.rescan(folderId);
      return (await files.status(folderId)).sequence;
    }),
  );
  const sequences: Record<string, number | undefined> = {};
  scans.forEach((scan, index) => {
    if (scan.status === 'rejected') throw scan.reason;
    sequences[folderIds[index]] = scan.value;
  });
  return sequences;
}
