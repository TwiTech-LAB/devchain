import { z } from 'zod';
import { TRACK_CHECKOUT_STATUSES } from './worktrees.types';

const HandoffInspectionSchema = z.object({
  name: z.string(),
  status: z.enum(TRACK_CHECKOUT_STATUSES),
  reason: z.string().nullable(),
});
export type HandoffInspection = z.infer<typeof HandoffInspectionSchema>;

export const HostWorktreesSchema = z.object({
  hasTracks: z.boolean().optional(),
  hasActiveTracks: z.boolean().optional(),
  lanes: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      branch: z.string(),
      dirty: z.boolean(),
      trackId: z.string().nullable(),
      inspection: HandoffInspectionSchema.nullable(),
    }),
  ),
});
export const LaneAdmissionSchema = z.object({ frozen: z.boolean() }).strict();

const TrackIdentitySchema = z.object({ trackId: z.string(), name: z.string() });
export const MaterializedTrackCheckoutsSchema = z.object({
  built: z.array(TrackIdentitySchema.extend({ path: z.string(), branch: z.string() })),
  warnings: z.array(
    TrackIdentitySchema.extend({
      reason: z.string(),
      leftoverPath: z.string().optional(),
      stagedPath: z.string().optional(),
      modulesPath: z.string().optional(),
      recoveryRef: z.string().optional(),
    }),
  ),
});
export type MaterializedTrackCheckouts = z.infer<typeof MaterializedTrackCheckoutsSchema>;

export const TrackReleaseRefusalSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z
    .object({
      tracks: z
        .array(z.object({ name: z.string(), reason: z.string(), path: z.string().optional() }))
        .optional(),
    })
    .passthrough()
    .optional(),
});
