import { z } from 'zod';

export const settingsActivityChangedEvent = {
  name: 'settings.activity.changed',
  schema: z.object({}).strict(),
} as const;
