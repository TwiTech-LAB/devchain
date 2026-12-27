import { z } from 'zod';
import { transcriptMetricsSchema } from './transcript-metrics.schema';

export const sessionTranscriptEndedEvent = {
  name: 'session.transcript.ended',
  schema: z.object({
    sessionId: z.string().min(1),
    transcriptPath: z.string().min(1),
    finalMetrics: transcriptMetricsSchema,
    endReason: z.enum(['session.stopped', 'session.crashed', 'watcher.closed', 'file.deleted']),
  }),
} as const;

export type SessionTranscriptEndedEventPayload = z.infer<typeof sessionTranscriptEndedEvent.schema>;
