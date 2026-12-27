import { EPIC_KINDS } from '../../storage/models/domain.models';
import { z } from 'zod';

// Actor schema: who triggered this event (null if unknown/system)
const actorSchema = z
  .object({
    type: z.enum(['agent', 'guest']),
    id: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  })
  .nullable()
  .optional();

export const epicCreatedEvent = {
  name: 'epic.created',
  schema: z.object({
    epicId: z.string().min(1),
    projectId: z.string().min(1),
    trackId: z.string().min(1).nullable().optional(),
    kind: z.enum(EPIC_KINDS).nullable().optional(),
    remediatesEpicId: z.string().min(1).nullable().optional(),
    remediatesTaskId: z.string().min(1).nullable().optional(),
    title: z.string().min(1),
    statusId: z.string().min(1).nullable(),
    agentId: z.string().min(1).nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
    actor: actorSchema, // Who triggered this event (null if unknown/system)
    // Resolved names for readability
    projectName: z.string().min(1).optional(),
    statusName: z.string().min(1).optional(),
    agentName: z.string().min(1).optional(),
    parentTitle: z.string().min(1).optional(),
    epicTitle: z.string().min(1).optional(),
    assignmentRecipientIds: z.array(z.string().min(1)).optional(),
    parentAgentId: z.string().min(1).optional(),
    parentAgentName: z.string().min(1).optional(),
    creatorName: z.string().min(1).optional(),
    subEpicRecipientIds: z.array(z.string().min(1)).optional(),
  }),
} as const;

export type EpicCreatedEventPayload = z.infer<typeof epicCreatedEvent.schema>;
