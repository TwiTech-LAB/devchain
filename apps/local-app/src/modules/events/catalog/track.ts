import { z } from 'zod';

const schema = z.object({
  projectId: z.string().min(1),
  trackId: z.string().min(1),
});

export const trackCreatedEvent = { name: 'track.created', schema } as const;
export const trackUpdatedEvent = { name: 'track.updated', schema } as const;
export const trackRemovedEvent = { name: 'track.removed', schema } as const;
