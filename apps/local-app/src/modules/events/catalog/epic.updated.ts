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

// Change tracking schemas for individual fields
const titleChangeSchema = z.object({
  previous: z.string(),
  current: z.string(),
});

const descriptionChangeSchema = z.object({
  previous: z.string().nullable(),
  current: z.string().nullable(),
});

const statusIdChangeSchema = z.object({
  previous: z.string().nullable(),
  current: z.string().nullable(),
  previousName: z.string().optional(),
  currentName: z.string().optional(),
});

const agentIdChangeSchema = z.object({
  previous: z.string().nullable(),
  current: z.string().nullable(),
  previousName: z.string().optional(),
  currentName: z.string().optional(),
});

const parentIdChangeSchema = z.object({
  previous: z.string().nullable(),
  current: z.string().nullable(),
  previousTitle: z.string().optional(),
  currentTitle: z.string().optional(),
});

// Ordinary external task link ids; the keys are the remote keys for display.
const externalTaskChangeSchema = z.object({
  previous: z.string().nullable(),
  current: z.string().nullable(),
  previousKey: z.string().optional(),
  currentKey: z.string().optional(),
});

export const epicUpdatedEvent = {
  name: 'epic.updated',
  schema: z.object({
    epicId: z.string().min(1),
    projectId: z.string().min(1),
    trackId: z.string().min(1).nullable().optional(),
    parentId: z.string().min(1).nullable(),
    version: z.number().int().positive(),
    epicTitle: z.string().min(1),
    projectName: z.string().min(1).optional(),
    actor: actorSchema, // Who triggered this event (null if unknown/system)
    recipientIds: z.array(z.string().min(1)).optional(),
    changes: z.object({
      kind: z
        .object({ previous: z.enum(EPIC_KINDS).nullable(), current: z.enum(EPIC_KINDS).nullable() })
        .optional(),
      title: titleChangeSchema.optional(),
      description: descriptionChangeSchema.optional(),
      trackId: z
        .object({
          previous: z.string().min(1).nullable(),
          current: z.string().min(1).nullable(),
        })
        .optional(),
      statusId: statusIdChangeSchema.optional(),
      agentId: agentIdChangeSchema.optional(),
      parentId: parentIdChangeSchema.optional(),
      externalTask: externalTaskChangeSchema.optional(),
    }),
  }),
} as const;

export type EpicUpdatedEventPayload = z.infer<typeof epicUpdatedEvent.schema>;
