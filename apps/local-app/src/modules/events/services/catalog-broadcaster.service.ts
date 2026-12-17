import { Injectable, Inject, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createLogger } from '../../../common/logging/logger';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import { broadcastRegistry } from '../catalog/broadcast-registry';
import { projectBroadcast, type ProjectedBroadcast } from '../catalog/project-broadcast';
import type { SessionTranscriptUpdatedEventPayload } from '../catalog/session.transcript.updated';

const logger = createLogger('CatalogBroadcaster');
const TRANSCRIPT_NOTICE_INTERVAL_MS = 1000;

type Refetch = Extract<SessionTranscriptUpdatedEventPayload, { kind: 'full-refetch-required' }>;

interface TranscriptNotice extends ProjectedBroadcast {
  payload: Omit<Refetch, 'transcriptPath'>;
}

function transcriptNotice({ topic, type, payload }: ProjectedBroadcast): TranscriptNotice {
  const update = payload as TranscriptNotice['payload'] | { kind: 'delta'; sessionId: string };
  return {
    topic,
    type,
    payload: {
      kind: 'full-refetch-required',
      sessionId: update.sessionId,
      sourceChangeKind:
        update.kind === 'full-refetch-required' ? update.sourceChangeKind : 'unknown-full-parse',
    },
  };
}

@Injectable()
export class CatalogBroadcasterService implements OnModuleInit, OnModuleDestroy {
  private readonly unsubscribe: Array<() => void> = [];
  private readonly transcriptWindows = new Map<
    string,
    { timer: NodeJS.Timeout; pending?: TranscriptNotice }
  >();

  constructor(
    private readonly eventEmitter: EventEmitter2,
    @Inject(REALTIME_BROADCASTER) private readonly broadcaster: RealtimeBroadcaster,
  ) {}

  onModuleInit(): void {
    for (const [eventName, entries] of Object.entries(broadcastRegistry)) {
      const handler = (payload: Record<string, unknown>) => {
        for (const entry of entries) {
          try {
            if (entry.shouldBroadcast && !entry.shouldBroadcast(payload)) continue;
            const projected = projectBroadcast(entry, payload);
            if (eventName === 'session.transcript.updated') {
              this.queueTranscriptNotice(transcriptNotice(projected));
              continue;
            }
            if (eventName === 'session.transcript.ended') {
              const pending = this.clearTranscriptWindow(projected.topic);
              if (pending) this.sendTranscriptNotice(pending);
            }
            this.broadcaster.broadcastEvent(projected.topic, projected.type, projected.payload);
          } catch (error) {
            logger.error(
              {
                error,
                eventName,
                topic: typeof entry.topic === 'string' ? entry.topic : '(dynamic)',
              },
              'CatalogBroadcaster failed to broadcast',
            );
          }
        }
      };
      this.eventEmitter.on(eventName, handler);
      this.unsubscribe.push(() => this.eventEmitter.off(eventName, handler));
    }

    logger.info(
      { eventCount: Object.keys(broadcastRegistry).length },
      'CatalogBroadcaster registered broadcast handlers',
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    for (const { timer } of this.transcriptWindows.values()) clearTimeout(timer);
    this.transcriptWindows.clear();
  }

  private queueTranscriptNotice(notice: TranscriptNotice): void {
    const { topic } = notice;
    const active = this.transcriptWindows.get(topic);
    if (active) {
      active.pending = notice;
      return;
    }

    // Measure from delivery so a busy session cannot postpone its trailing notice.
    const timer = setTimeout(() => {
      const pending = this.clearTranscriptWindow(topic);
      if (pending) this.queueTranscriptNotice(pending);
    }, TRANSCRIPT_NOTICE_INTERVAL_MS);
    this.transcriptWindows.set(topic, { timer });
    this.sendTranscriptNotice(notice);
  }

  private clearTranscriptWindow(topic: string): TranscriptNotice | undefined {
    const active = this.transcriptWindows.get(topic);
    if (!active) return;
    clearTimeout(active.timer);
    this.transcriptWindows.delete(topic);
    return active.pending;
  }

  private sendTranscriptNotice({ topic, type, payload }: TranscriptNotice): void {
    try {
      this.broadcaster.broadcastEvent(topic, type, payload);
    } catch (error) {
      logger.error({ error, topic }, 'Failed to broadcast transcript notice');
    }
  }
}
