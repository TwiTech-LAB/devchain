import { NotFoundError } from '../../../../../common/errors/error-types';
import { isGuestSessionIdentity } from '../../../../../common/guest-session-identity';
import type { AgentStorage, GuestStorage } from '../../../../storage/interfaces/storage.interface';
import type { TrackScope } from '../../../../storage/models/track-scope';
import type { GuestRegistration } from '../../../../terminal/services/terminal-delivery.types';

export type ResolvedRecipient =
  | { readonly type: 'agent'; readonly id: string; readonly name: string }
  | {
      readonly type: 'guest';
      readonly id: string;
      readonly name: string;
      readonly registration: GuestRegistration | null;
    };

type StorageContext = { storage: AgentStorage & GuestStorage };

export async function resolveRecipientByName(
  ctx: StorageContext,
  projectId: string,
  name: string,
  scope: TrackScope,
): Promise<ResolvedRecipient | null> {
  try {
    const agent = await ctx.storage.getAgentByName(projectId, name, scope, {
      excludeDisabled: true,
    });
    return {
      type: 'agent',
      id: agent.id,
      name: agent.name,
    };
  } catch (error) {
    if (!(error instanceof NotFoundError)) {
      throw error;
    }
  }

  const guest = scope === 'main' ? await ctx.storage.getGuestByName(projectId, name) : null;
  if (guest) {
    // The row and display name can change while another recipient launches.
    const { id, name: guestName, tmuxSessionId, projectId: originalProject } = guest;
    const { storage } = ctx;
    const readIdentity = async () => {
      if (!id || !tmuxSessionId || originalProject !== projectId) return null;
      const current = await storage.getGuestRegistration(id);
      if (
        !current ||
        current.guest.id !== id ||
        current.guest.projectId !== projectId ||
        current.guest.name !== guestName ||
        current.guest.tmuxSessionId !== tmuxSessionId
      )
        return null;
      return current.sessionIdentity;
    };
    // A known guest without verifiable history fails independently. A later
    // lookup must never supply an identity that was missing at selection.
    const sessionIdentity = await readIdentity().catch(() => null);
    const registration = isGuestSessionIdentity(sessionIdentity)
      ? Object.freeze({
          guestId: id,
          projectId,
          tmuxSessionId,
          sessionIdentity,
          isCurrent: async () => (await readIdentity()) === sessionIdentity,
        })
      : null;
    return { type: 'guest', id, name: guestName, registration };
  }

  return null;
}

export async function getAvailableRecipientNames(
  ctx: StorageContext,
  projectId: string,
  scope: TrackScope,
): Promise<string[]> {
  const [agentsResult, guests] = await Promise.all([
    ctx.storage.listAgents(projectId, scope, { limit: 100, offset: 0, excludeDisabled: true }),
    scope === 'main' ? ctx.storage.listGuests(projectId) : [],
  ]);

  const agentNames = agentsResult.items.map((a) => a.name);
  const guestNames = guests.map((g) => `${g.name} (guest)`);

  return [...agentNames, ...guestNames];
}
