import { RemoteApiKeyService } from '../remotes/auth/remote-api-key.service';
import { remoteFetch, requireRemoteTls } from '../remotes/transport/remote-tls';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { VaultUnavailableError } from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import {
  STORAGE_SERVICE,
  type ProviderAuthStorage,
  type RemoteStorage,
} from '../storage/interfaces/storage.interface';
import { ambiguousProviders, ProviderAuthNotSavedError } from './provider-auth-not-saved.error';
import type { KeptLoginCopy, LoginCopy, UnsavedLogin } from './provider-auth.dto';
import type { ProviderAuthFamilyReport } from './provider-auth-watcher.service';
import { ProviderAuthVaultService, type LoginCopies } from './provider-auth-vault.service';
import type { KeptLogin } from './vm-logins';

const logger = createLogger('ProviderAuthWriteback');

// Same bound as the health poll: a hung host must not delay the next poll.
const REQUEST_TIMEOUT_MS = 3000;

const FamiliesResponseSchema = z.array(
  z
    .object({
      provider: z.string().min(1).max(32),
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(512),
            contentBase64: z.string(),
            mtime: z.number().nonnegative(),
          }),
        )
        .min(1),
    })
    .strict(),
);

export interface PulledFamilyStatus {
  provider: string;
  entryId: string;
  lastWritebackAt: string | null;
}

export interface PullFamiliesResult {
  /** True when the host answered and home stored its content; else the report is the last stored one. */
  pulled: boolean;
  /** Providers with several held logins for one login file: only a Release can settle them. */
  ambiguous?: string[];
  /** Providers whose content arrived but could not be stored. */
  notStored?: string[];
  /** The logins that only the VM has, with names such as `codex` or `opencode:<provider id>`. */
  unsavedLogins?: UnsavedLogin[];
  /** Held entries that this pull did not refresh, because the VM has another login or none. */
  keptLogins?: KeptLogin[];
  families: PulledFamilyStatus[];
}

/**
 * Home's side of the family write-back: pulls changed login files from each
 * host on the health poll and refreshes the checked-out vault entries. The
 * `since` mtime filter keeps a poll cheap — content crosses only when a file
 * changed. `pullFamiliesNow` is the pre-destroy pull of the reset and delete
 * paths: with the host down it reports the last stored payload's write-back
 * time instead.
 */
@Injectable()
export class ProviderAuthWritebackService {
  /** remoteId → the newest family mtime home has stored (in-memory; a restart re-pulls). */
  private readonly lastSeenMtimes = new Map<string, number>();

  private readonly pauses = new Map<string, string>();
  /** remoteId → the newest queued pull; each pull waits for the one before it. */
  private readonly tails = new Map<string, Promise<unknown>>();

  async pause(remoteId: string, operationId: string): Promise<void> {
    this.pauses.set(operationId, remoteId);
    await this.tails.get(remoteId)?.catch(() => undefined);
  }

  resume(operationId: string): void {
    const remoteId = this.pauses.get(operationId);
    this.pauses.delete(operationId);
    if (remoteId) this.lastSeenMtimes.delete(remoteId);
  }

  private async isPaused(remoteId: string): Promise<boolean> {
    if ([...this.pauses.values()].includes(remoteId)) return true;
    const operations = await this.storage.listRemoteOperations({
      remoteId,
      kinds: ['update_logins'],
      states: ['running', 'failed'],
    });
    return (
      operations.some((operation) => operation.details.writebackPaused === true) ||
      [...this.pauses.values()].includes(remoteId)
    );
  }

  private track<T>(remoteId: string, work: () => Promise<T>): Promise<T> {
    // A slower, older response must never overwrite a newer family snapshot.
    const previous = this.tails.get(remoteId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(work);
    this.tails.set(remoteId, pending);
    return pending.finally(() => {
      if (this.tails.get(remoteId) === pending) this.tails.delete(remoteId);
    });
  }

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: ProviderAuthStorage & RemoteStorage,
    private readonly vault: ProviderAuthVaultService,
    private readonly apiKeys: RemoteApiKeyService,
  ) {}

  /** One health-poll tick. Silent on every tolerated outcome: older hosts answer
   *  404, plain instances 409, and a write-back failure must never mark a remote offline. */
  pullIfChanged(remoteId: string, baseUrl: string, certificate: string): Promise<void> {
    return this.track(remoteId, async () => {
      try {
        if (await this.isPaused(remoteId)) return;
        // Write-back only updates families checked out to this remote; with none
        // there is nothing to pull, so the poll skips the host request.
        if ((await this.vault.familiesOfRemote(remoteId)).length === 0) return;
        await this.pull(remoteId, baseUrl, certificate, randomUUID());
      } catch (error) {
        logger.debug({ err: error, remoteId }, 'Family write-back pull skipped');
      }
    });
  }

  /**
   * The synchronous pull before a reset or delete: newest content when the
   * host answers; with the host down the vault keeps the last stored payload
   * and the result carries its `lastWritebackAt`. The ids in `unsavedLogins` are valid for
   * `operationId`; without one, no confirmation can match them. Only `copies` stores a login as a
   * new entry.
   */
  pullFamiliesNow(
    remoteId: string,
    operationId: string = randomUUID(),
    copies?: LoginCopies,
  ): Promise<PullFamiliesResult> {
    return this.track(remoteId, () => this.pullFamiliesUnpaused(remoteId, operationId, copies));
  }

  private async pullFamiliesUnpaused(
    remoteId: string,
    operationId: string,
    copies?: LoginCopies,
  ): Promise<PullFamiliesResult> {
    if (await this.isPaused(remoteId)) {
      return { pulled: false, families: await this.vault.familiesOfRemote(remoteId) };
    }
    const remote = await this.storage.getRemote(remoteId);
    let pulled = false;
    let unsavedLogins: UnsavedLogin[] = [];
    let keptLogins: KeptLogin[] = [];
    let notSaved: Pick<PullFamiliesResult, 'ambiguous' | 'notStored'> = {};
    try {
      if (remote.baseUrl) {
        const { baseUrl, certificate } = requireRemoteTls(remote);
        // The caller may destroy the VM next, so ask for every file and not only for changes.
        this.lastSeenMtimes.delete(remoteId);
        ({ unsavedLogins, keptLogins } = await this.pull(
          remoteId,
          baseUrl,
          certificate,
          operationId,
          copies,
        ));
        pulled = true;
      }
    } catch (error) {
      // The host answered but home cannot store its content: going on with the
      // last report would release or destroy the VM's newer logins.
      if (error instanceof VaultUnavailableError) throw error;
      if (error instanceof ProviderAuthNotSavedError) {
        const { ambiguous, failed } = error;
        ({ unsavedLogins, keptLogins } = error);
        notSaved = {
          ...(ambiguous.length > 0 && { ambiguous }),
          ...(failed.length > 0 && { notStored: failed }),
        };
      }
      logger.warn(
        { err: error, remoteId },
        'Families pull before reset/delete used the last report',
      );
    }
    return {
      pulled,
      ...notSaved,
      ...(unsavedLogins.length > 0 && { unsavedLogins }),
      ...(keptLogins.length > 0 && { keptLogins }),
      families: await this.vault.familiesOfRemote(remoteId),
    };
  }

  /**
   * The logins of `providers` that are lost when their files on the VM go. Writes only `copies`, so
   * it also works while the write-back is paused. Null when the VM cannot be read.
   */
  async loginsOnlyOnVm(
    remoteId: string,
    providers: string[],
    operationId: string,
    copies?: LoginCopies,
  ): Promise<UnsavedLogin[] | null> {
    const reports = await this.readAllFamilies(remoteId);
    if (!reports) return null;
    return this.vault.loginsOnlyOnVm(
      remoteId,
      reports.filter(({ provider }) => providers.includes(provider)),
      operationId,
      copies,
    );
  }

  /** Every login file of the VM; null when it cannot be read. */
  private async readAllFamilies(remoteId: string): Promise<ProviderAuthFamilyReport[] | null> {
    try {
      const { baseUrl, certificate } = requireRemoteTls(await this.storage.getRemote(remoteId));
      return await this.fetchFamilies(remoteId, baseUrl, certificate, 0);
    } catch (error) {
      logger.warn({ err: error, remoteId }, 'The logins on the VM could not be read');
      return null;
    }
  }

  /**
   * Deletes the copies of a cancelled operation that the VM provably still has, because it renews
   * the login and a free copy then goes out of date. A copy stays without this proof, when it was
   * changed, or when a VM or another open operation uses it. Never throws.
   */
  async removeCopies(
    remoteId: string,
    operationId: string,
    copies: readonly LoginCopy[],
  ): Promise<{ removed: LoginCopy[]; kept: KeptLoginCopy[] }> {
    const removed: LoginCopy[] = [];
    const kept: KeptLoginCopy[] = [];
    const reports = await this.readAllFamilies(remoteId);
    for (const copy of copies) {
      if (!reports || !(await this.isCopyOnVm(copy, reports))) {
        kept.push({ ...copy, reason: 'unproven' });
        continue;
      }
      try {
        const used = (
          await this.storage.listRemoteOperations({ states: ['running', 'failed'] })
        ).some(
          ({ id, details }) => id !== operationId && JSON.stringify(details).includes(copy.entryId),
        );
        const gone =
          !used &&
          (await this.storage.deleteUnchangedProviderAuthEntry(copy.entryId, copy.updatedAt));
        (gone ? removed : kept).push(copy);
      } catch (error) {
        logger.warn({ err: error, entryId: copy.entryId }, 'A saved login copy was not removed');
        kept.push({ ...copy, reason: 'delete-failed' });
      }
    }
    return { removed, kept };
  }

  /** A failed check is no proof, for example while the Vault is locked. */
  private async isCopyOnVm(copy: LoginCopy, reports: ProviderAuthFamilyReport[]): Promise<boolean> {
    try {
      return await this.vault.isCopyOnVm(copy, reports);
    } catch (error) {
      logger.warn({ err: error, entryId: copy.entryId }, 'A saved login copy was not compared');
      return false;
    }
  }

  private async pull(
    remoteId: string,
    baseUrl: string,
    certificate: string,
    operationId: string,
    copies?: LoginCopies,
  ): Promise<{ unsavedLogins: UnsavedLogin[]; keptLogins: KeptLogin[] }> {
    // The time seen so far belongs to one of several entries. Ask for everything until a
    // Release leaves one entry, which then gets the content of the VM.
    if (ambiguousProviders(await this.vault.familiesOfRemote(remoteId)).length > 0) {
      this.lastSeenMtimes.delete(remoteId);
    }
    const since = this.lastSeenMtimes.get(remoteId) ?? 0;
    const families = await this.fetchFamilies(remoteId, baseUrl, certificate, since);
    // An empty answer to a full request means that the VM has no login file at all.
    if (families.length === 0 && since > 0) return { unsavedLogins: [], keptLogins: [] };
    let newest = since;
    for (const family of families) {
      for (const file of family.files) {
        newest = Math.max(newest, file.mtime);
      }
    }
    const result = await this.vault.writeBackFamilies(remoteId, families, operationId, copies);
    this.lastSeenMtimes.set(remoteId, newest);
    return result;
  }

  /**
   * Empty when nothing changed. Throws when the host refuses the request (an
   * older version answers 404, a plain instance 409) or answers an unexpected
   * body: that is not a pull, so `pullFamiliesNow` reports `pulled: false` and
   * a release or destroy never claims content it did not receive.
   */
  private async fetchFamilies(
    remoteId: string,
    baseUrl: string,
    certificate: string,
    sinceMs: number,
  ): Promise<ProviderAuthFamilyReport[]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timeout.unref?.();
    // File times have a fraction of a millisecond, and older hosts accept only whole
    // numbers. Rounding up still skips the file already stored.
    const since = Math.ceil(sinceMs);
    try {
      const response = await remoteFetch(
        `${baseUrl.replace(/\/+$/, '')}/api/host/provider-auth/families?since=${since}`,
        { signal: controller.signal, headers: await this.apiKeys.headers(remoteId) },
        certificate,
      );
      if (!response.ok) {
        throw new Error(`Families request answered ${response.status}`);
      }
      const parsed = FamiliesResponseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        throw new Error('Families answer had an unexpected shape');
      }
      return parsed.data;
    } finally {
      clearTimeout(timeout);
    }
  }
}
