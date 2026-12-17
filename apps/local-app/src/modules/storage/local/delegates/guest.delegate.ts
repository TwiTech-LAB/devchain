import { randomUUID } from 'node:crypto';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { guests, settings } from '../../db/schema';
import { GUEST_SESSION_PREFIX, guestBinding, guestSnapshot } from '../helpers/guest-session';
import type { GuestRegistrationSnapshot, GuestStorage } from '../../interfaces/storage.interface';
import type { CreateGuest, Guest } from '../../models/domain.models';
import { ConflictError, NotFoundError } from '../../../../common/errors/error-types';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

export class GuestStorageDelegate extends BaseStorageDelegate implements GuestStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async createGuest(
    data: CreateGuest,
    sessionIdentity: string,
    replace?: GuestRegistrationSnapshot,
  ): Promise<Guest> {
    const now = new Date().toISOString();
    const guest: Guest = {
      id: randomUUID(),
      projectId: data.projectId,
      name: data.name,
      description: data.description ?? null,
      tmuxSessionId: data.tmuxSessionId,
      lastSeenAt: data.lastSeenAt,
      createdAt: now,
      updatedAt: now,
    };
    const binding = guestBinding(guest, sessionIdentity);
    return this.txRunner.runImmediateQueued(() => {
      if (replace) {
        const current = this.readRegistration(replace.guest.id);
        if (
          !current ||
          current.revision !== replace.revision ||
          current.guest.projectId !== replace.guest.projectId ||
          current.guest.tmuxSessionId !== guest.tmuxSessionId ||
          current.sessionIdentity !== replace.sessionIdentity ||
          current.sessionIdentity === sessionIdentity
        )
          throw new ConflictError('Guest registration changed or is still active');
        this.removeGuest(current.guest.id);
      }
      const sameName = this.db
        .select({ id: guests.id })
        .from(guests)
        .where(
          and(
            eq(guests.projectId, guest.projectId),
            sql`${guests.name} = ${guest.name} COLLATE NOCASE`,
          ),
        )
        .get();
      if (sameName) throw new ConflictError('Guest name already exists in project');
      const sameSession = this.db
        .select({ id: guests.id })
        .from(guests)
        .where(eq(guests.tmuxSessionId, guest.tmuxSessionId))
        .get();
      if (sameSession) throw new ConflictError('Guest tmux session already registered');
      const inserted = this.db.insert(guests).values(guest).run();
      const saved = this.db
        .insert(settings)
        .values({
          id: randomUUID(),
          key: GUEST_SESSION_PREFIX + guest.id,
          value: binding,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (inserted.changes !== 1 || saved.changes !== 1)
        throw new Error('Guest registration was not saved');
      return guest;
    });
  }

  private readRegistration(id: string): GuestRegistrationSnapshot | null {
    // Read the JSON as text. Corruption means no trusted association, while
    // an actual database error must still abort the caller's operation.
    const row = this.db
      .select({ guest: guests, raw: sql<string | null>`${settings.value}` })
      .from(guests)
      .leftJoin(settings, eq(settings.key, GUEST_SESSION_PREFIX + id))
      .where(eq(guests.id, id))
      .get();
    return row ? guestSnapshot(row.guest, row.raw) : null;
  }

  async getGuestRegistration(id: string): Promise<GuestRegistrationSnapshot | null> {
    return this.readRegistration(id);
  }

  async applyGuestHealth(
    expected: GuestRegistrationSnapshot,
    change: 'refresh' | 'retire',
  ): Promise<boolean> {
    const { id } = expected.guest;
    return this.txRunner.runImmediateQueued(() => {
      // Another tick or an explicit replacement may have committed during the probe.
      const current = this.readRegistration(id);
      if (!current || current.revision !== expected.revision) return false;
      if (change === 'retire') {
        this.removeGuest(id);
        return true;
      }
      if (!current.sessionIdentity) return false;
      const now = new Date().toISOString();
      return (
        this.db
          .update(guests)
          .set({ lastSeenAt: now, updatedAt: now })
          .where(eq(guests.id, id))
          .run().changes === 1
      );
    });
  }

  async getGuest(id: string): Promise<Guest> {
    const rows = await this.db.select().from(guests).where(eq(guests.id, id)).limit(1);

    if (rows.length === 0) {
      throw new NotFoundError('Guest', id);
    }

    return rows[0] as Guest;
  }

  async getGuestByName(projectId: string, name: string): Promise<Guest | null> {
    const rows = await this.db
      .select()
      .from(guests)
      .where(and(eq(guests.projectId, projectId), sql`${guests.name} = ${name} COLLATE NOCASE`))
      .limit(1);

    if (rows.length === 0) {
      return null;
    }

    return rows[0] as Guest;
  }

  async getGuestByTmuxSessionId(tmuxSessionId: string): Promise<Guest | null> {
    const rows = await this.db
      .select()
      .from(guests)
      .where(eq(guests.tmuxSessionId, tmuxSessionId))
      .limit(1);

    if (rows.length === 0) {
      return null;
    }

    return rows[0] as Guest;
  }

  async getGuestsByIdPrefix(prefix: string): Promise<Guest[]> {
    // Use SQL LIKE for efficient prefix matching (uses index)
    const rows = await this.db
      .select()
      .from(guests)
      .where(like(guests.id, `${prefix}%`));

    return rows as Guest[];
  }

  async listGuests(projectId: string): Promise<Guest[]> {
    const rows = await this.db
      .select()
      .from(guests)
      .where(eq(guests.projectId, projectId))
      .orderBy(asc(guests.name));

    return rows as Guest[];
  }

  async listAllGuests(): Promise<Guest[]> {
    const rows = await this.db.select().from(guests).orderBy(asc(guests.createdAt));

    return rows as Guest[];
  }

  private removeGuest(id: string): void {
    this.db
      .delete(settings)
      .where(eq(settings.key, GUEST_SESSION_PREFIX + id))
      .run();
    const result = this.db.delete(guests).where(eq(guests.id, id)).run();
    if (result.changes !== 1) throw new NotFoundError('Guest', id);
  }

  async deleteGuest(id: string): Promise<void> {
    return this.txRunner.runImmediateQueued(() => this.removeGuest(id));
  }

  async updateGuestLastSeen(id: string, lastSeenAt: string): Promise<Guest> {
    // Verify guest exists
    const existing = await this.getGuest(id);

    const now = new Date().toISOString();

    await this.db
      .update(guests)
      .set({
        lastSeenAt,
        updatedAt: now,
      })
      .where(eq(guests.id, id));

    return {
      ...existing,
      lastSeenAt,
      updatedAt: now,
    };
  }
}
