import { z } from 'zod';

export const integrationManagedSubtaskRemovedEvent = {
  name: 'integration.managed_subtask.removed',
  schema: z
    .object({
      epicId: z.string().min(1),
      provider: z.enum(['clickup', 'jira']),
      connectionId: z.string().min(1),
    })
    .strict(),
} as const;

export type IntegrationManagedSubtaskRemovedEventPayload = z.infer<
  typeof integrationManagedSubtaskRemovedEvent.schema
>;
