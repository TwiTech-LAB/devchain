import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isGuestSessionIdentity } from '../../../../common/guest-session-identity';
import type { GuestRegistrationSnapshot } from '../../interfaces/storage.interface';
import type { Guest } from '../../models/domain.models';

export const GUEST_SESSION_PREFIX = '__local.guest-session:';

const bindingSchema = z
  .object({
    version: z.literal(1),
    guestId: z.string().min(1),
    projectId: z.string().min(1),
    tmuxSessionId: z.string().min(1),
    sessionIdentity: z.string().refine(isGuestSessionIdentity),
  })
  .strict();

export function guestBinding(guest: Guest, sessionIdentity: string) {
  return bindingSchema.parse({
    version: 1,
    guestId: guest.id,
    projectId: guest.projectId,
    tmuxSessionId: guest.tmuxSessionId,
    sessionIdentity,
  });
}

function readIdentity(guest: Guest, raw: string | null): string | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const binding = bindingSchema.safeParse(value);
  if (!binding.success) return null;
  const { guestId, projectId, tmuxSessionId, sessionIdentity } = binding.data;
  return guestId === guest.id &&
    projectId === guest.projectId &&
    tmuxSessionId === guest.tmuxSessionId
    ? sessionIdentity
    : null;
}

export function guestSnapshot(guest: Guest, raw: string | null): GuestRegistrationSnapshot {
  // Distinguish even two different malformed bindings for conditional replacement.
  const revision = createHash('sha256')
    .update(JSON.stringify([guest, raw]))
    .digest('hex');
  return Object.freeze({
    guest: Object.freeze(guest),
    sessionIdentity: readIdentity(guest, raw),
    revision,
  });
}
