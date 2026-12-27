import { Inject, Injectable } from '@nestjs/common';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import { generateHostApiKey } from '../host-api-key';

export function remoteAuthorization(key: string | null | undefined): Record<string, string> {
  return key ? { authorization: `Bearer ${key}` } : {};
}

/** Refusals of a pending key before it is tried only at the interval below. */
const PENDING_KEY_QUICK_TRIES = 3;
const PENDING_KEY_RETRY_MS = 10 * 60_000;

@Injectable()
export class RemoteApiKeyService {
  private readonly memo = new Map<string, Promise<string | null>>();
  /** remoteId → how often the VM refused the pending key, and when it may be tried again. */
  private readonly pendingRefusals = new Map<string, { count: number; nextTryAt: number }>();

  constructor(@Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage) {}

  get(remoteId: string): Promise<string | null> {
    const memoized = this.memo.get(remoteId);
    if (memoized) return memoized;
    const pending = this.storage.readRemoteApiKey(remoteId);
    this.memo.set(remoteId, pending);
    void pending.catch(() => {
      if (this.memo.get(remoteId) === pending) this.memo.delete(remoteId);
    });
    return pending;
  }

  async getOrCreate(remoteId: string): Promise<string> {
    const existing = await this.get(remoteId);
    if (existing) return existing;
    await this.save(remoteId, generateHostApiKey(), true);
    return (await this.get(remoteId))!;
  }

  async save(remoteId: string, key: string, onlyIfAbsent = false): Promise<void> {
    try {
      await this.storage.saveRemoteApiKey(remoteId, key, onlyIfAbsent);
    } finally {
      this.memo.delete(remoteId);
    }
  }

  /** The key of a reset that the VM did not confirm yet. */
  getPending(remoteId: string): Promise<string | null> {
    return this.storage.readPendingRemoteApiKey(remoteId);
  }

  async savePending(remoteId: string, key: string): Promise<void> {
    await this.storage.savePendingRemoteApiKey(remoteId, key);
    this.pendingRefusals.delete(remoteId);
  }

  /**
   * The pending key, or null while no try is due. A key made on the VM itself replaces the
   * pending one for good, so refusals must not send it at every poll.
   */
  async pendingToTry(remoteId: string): Promise<string | null> {
    const refusals = this.pendingRefusals.get(remoteId);
    if (refusals && Date.now() < refusals.nextTryAt) return null;
    return this.getPending(remoteId);
  }

  notePendingRefused(remoteId: string): void {
    const count = (this.pendingRefusals.get(remoteId)?.count ?? 0) + 1;
    const wait = count < PENDING_KEY_QUICK_TRIES ? 0 : PENDING_KEY_RETRY_MS;
    this.pendingRefusals.set(remoteId, { count, nextTryAt: Date.now() + wait });
  }

  async headers(remoteId: string): Promise<Record<string, string>> {
    return remoteAuthorization(await this.get(remoteId));
  }
}
