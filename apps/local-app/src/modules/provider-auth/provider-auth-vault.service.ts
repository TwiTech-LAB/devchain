import { homedir } from 'node:os';
import { join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
  VaultUnavailableError,
} from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import { ProviderAdapterFactory } from '../providers/adapters/provider-adapter.factory';
import {
  STORAGE_SERVICE,
  type ProviderAuthStorage,
  type RemoteStorage,
} from '../storage/interfaces/storage.interface';
import type { ProviderAuthEntry, ProviderAuthPayload } from '../storage/models/domain.models';
import {
  OPENCODE_AUTH_FILE_PATH,
  PROVIDER_AUTH_ADAPTERS,
  type ProviderAuthAdapterSpec,
  type ProviderAuthClaimBundle,
  type ProviderAuthClaimFile,
  type ProviderAuthGeneratedEntry,
  opencodeEntries,
  opencodePcAuthFilePath,
  specAcceptsPayload,
} from './provider-auth-adapters';
import {
  isOpencodeProviderId,
  PROVIDER_AUTH_LABEL_MAX_LENGTH,
  ProviderAuthEnvValueSchema,
  type CreateProviderAuthStaticData,
  type LoginCopy,
  type OpencodeLoginDto,
  type PerProviderIdImportResult,
  type ProviderAuthEntryDto,
  type ProviderAuthListItem,
  type UnsavedLogin,
} from './provider-auth.dto';
import { ambiguousProviders, ProviderAuthNotSavedError } from './provider-auth-not-saved.error';
import type { ProviderAuthFamilyReport } from './provider-auth-watcher.service';
import {
  loginFingerprint,
  loginsInFile,
  loginsInPayload,
  providerOfLogin,
  sameGrant,
  sameLogin,
  type KeptLogin,
  type NamedLogin,
} from './vm-logins';
import { OpencodePcLoginsReader } from './opencode-pc-logins.service';
import { DEVIN_PC_LOGIN_PATH_RULE, readDevinPcLogin } from './devin-pc-login';

const logger = createLogger('ProviderAuthVaultService');

/** The logins that a person chose to store as new entries, for one read of a VM. */
export interface LoginCopies {
  /** Only a login with this `name` and `id` is stored. */
  chosen: readonly UnsavedLogin[];
  /** What this operation stored before. */
  existing: readonly LoginCopy[];
  /** Must be durable: a later read makes no second copy only of what it finds in `existing`. */
  record(copy: LoginCopy): Promise<void>;
}

/** One read of the login files of a VM. */
interface VmLoginRead {
  remoteId: string;
  operationId: string;
  copies?: LoginCopies;
}

@Injectable()
export class ProviderAuthVaultService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: ProviderAuthStorage & RemoteStorage,
    private readonly adapters: ProviderAdapterFactory,
    private readonly pcOpencodeLogins: OpencodePcLoginsReader,
  ) {}

  /** Metadata only: the ciphertext column never crosses this method. */
  async list(): Promise<ProviderAuthListItem[]> {
    const entries = await this.storage.listProviderAuthEntries();
    const sources = await this.copySources();
    return entries.map((entry) => ({
      ...this.toDto(entry),
      savedFrom: sources.get(entry.id) ?? null,
    }));
  }

  /**
   * The VM of each saved copy, by entry id. Only a finished operation took the login from the VM.
   * The operations go with the row of their VM, so a removed VM is no source.
   */
  private async copySources(): Promise<Map<string, { remoteId: string; name: string }>> {
    const operations = await this.storage.listRemoteOperations({
      states: ['running', 'failed', 'cancelled'],
    });
    const { items: remotes } = await this.storage.listRemotes({ limit: 500 });
    const names = new Map(remotes.map(({ id, name }) => [id, name]));
    const sources = new Map<string, { remoteId: string; name: string }>();
    for (const { remoteId, details } of operations) {
      const name = names.get(remoteId);
      if (name === undefined) continue;
      const { savedLogins = [] } = details as { savedLogins?: LoginCopy[] };
      for (const { entryId } of savedLogins) sources.set(entryId, { remoteId, name });
    }
    return sources;
  }

  async get(id: string): Promise<ProviderAuthEntryDto> {
    return this.toDto(await this.storage.getProviderAuthEntry(id));
  }

  /** The OpenCode provider ids among `entryIds` (not secret; used to check the login list). */
  async opencodeProviderIds(entryIds: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const entryId of entryIds) {
      const payload = await this.storage.readProviderAuthPayload(entryId);
      ids.push(...Object.keys(opencodeEntries(payload)));
    }
    return ids;
  }

  async createStatic(input: CreateProviderAuthStaticData): Promise<ProviderAuthEntryDto> {
    const spec = this.requireSupportedProvider(input.provider);
    let payload: ProviderAuthPayload;
    if ('token' in input) {
      if (spec.payloadKind !== 'env' || spec.kind !== 'static') {
        throw new ValidationError(
          `Provider "${input.provider}" does not take a pasted token; store its login another way.`,
          { reason: 'provider_not_env_static' },
        );
      }
      payload = { payloadKind: 'env', envKey: spec.envKey, value: input.token };
    } else {
      payload = { payloadKind: 'env', envKey: input.envKey, value: input.value };
    }
    const entry = await this.storage.createProviderAuthEntry({
      provider: input.provider,
      kind: 'static',
      label: input.label,
      payload,
    });
    return this.toDto(entry);
  }

  /**
   * Imports selected entries of this PC's OpenCode `auth.json`. `api` and
   * `wellknown` entries become one static group; `oauth` entries are refused
   * because their refresh token rotates on use.
   */
  async importOpencode(providerIds: string[]): Promise<PerProviderIdImportResult[]> {
    const spec = this.requireSupportedProvider('opencode');
    if (spec.payloadKind !== 'opencode-entry') {
      throw new ValidationError('OpenCode entries are not importable on this instance.');
    }
    const authFile = await this.pcOpencodeLogins.read();
    if (!authFile) {
      throw new NotFoundError('OpenCode auth file', opencodePcAuthFilePath('<home>'));
    }

    const results = new Map<string, PerProviderIdImportResult>();
    const entries = new Map<string, Record<string, unknown>>();
    for (const providerId of providerIds) {
      const entry = authFile[providerId];
      if (!isPlainRecord(entry)) {
        results.set(providerId, { providerId, outcome: 'missing' });
        continue;
      }
      if (entry.type === 'oauth') {
        results.set(providerId, {
          providerId,
          outcome: 'refused',
          reason: 'oauth entries refresh on use; generate a family instead',
        });
        continue;
      }
      if (entry.type !== 'api' && entry.type !== 'wellknown') {
        results.set(providerId, {
          providerId,
          outcome: 'refused',
          reason: 'unknown auth entry type',
        });
        continue;
      }
      entries.set(providerId, entry);
    }
    if (entries.size > 0) {
      const created = await this.storage.createProviderAuthEntry({
        provider: 'opencode',
        kind: 'static',
        label: [...entries.keys()].join(', ').slice(0, 128),
        payload: { payloadKind: 'opencode-entries', entries: Object.fromEntries(entries) },
      });
      logger.info(
        { entryId: created.id, providerIds: [...entries.keys()] },
        'Imported OpenCode auth group',
      );
      for (const providerId of entries.keys()) {
        results.set(providerId, { providerId, outcome: 'imported', entryId: created.id });
      }
    }
    return providerIds.map((providerId) => results.get(providerId)!);
  }

  /**
   * Stores this PC's Devin CLI login as a static entry with the same payload as
   * a pasted key. Errors use fixed wording: they never carry the key, the file
   * content or a TOML parser message.
   */
  async importDevin(label: string): Promise<ProviderAuthEntryDto> {
    const spec = this.requireSupportedProvider('devin');
    if (spec.payloadKind !== 'env' || spec.kind !== 'static') {
      throw new ValidationError('Devin logins are not importable on this instance.');
    }
    const login = await readDevinPcLogin(process.env, homedir());
    switch (login.outcome) {
      case 'missing':
        throw new AppError(
          `No Devin login on this PC: ${login.path} does not exist. DevChain reads ${DEVIN_PC_LOGIN_PATH_RULE}.`,
          'not_found',
          404,
          { reason: 'devin_login_missing' },
        );
      case 'unreadable':
        throw new ValidationError(
          `DevChain cannot read the Devin login file on this PC: ${login.path}. Check that it is a file that your user can read.`,
          { reason: 'devin_login_unreadable' },
        );
      case 'invalid':
        throw new ValidationError('The Devin login file on this PC is not valid TOML.', {
          reason: 'devin_login_invalid',
        });
      case 'no-key':
        throw new ValidationError('The Devin login file on this PC has no windsurf_api_key.', {
          reason: 'devin_login_no_key',
        });
      case 'other-servers':
        throw new ValidationError(
          'This Devin login uses other server addresses. VM logins support only the standard Devin servers.',
          { reason: 'devin_login_other_servers' },
        );
      case 'found':
        break;
    }
    if (!ProviderAuthEnvValueSchema.safeParse(login.apiKey).success) {
      throw new ValidationError(
        'The windsurf_api_key in the Devin login file on this PC is not a single-line value.',
        { reason: 'devin_login_invalid_key' },
      );
    }
    const entry = await this.createStatic({ provider: 'devin', label, token: login.apiKey });
    logger.info({ entryId: entry.id }, 'Imported the Devin login of this PC');
    return entry;
  }

  /**
   * The logins in this PC's OpenCode auth file as ids with fixed types and
   * flags; no entry value crosses this method. A missing or malformed file
   * lists empty — `importOpencode` keeps its 404 because it cannot work
   * without the file.
   */
  async listOpencodeLogins(): Promise<OpencodeLoginDto[]> {
    const authFile = await this.pcOpencodeLogins.read();
    if (!authFile) return [];
    const staticOpencodeEntryIds = (await this.storage.listProviderAuthEntries())
      .filter((entry) => entry.provider === 'opencode' && entry.kind === 'static')
      .map((entry) => entry.id);
    const importedIds = new Set(await this.opencodeProviderIds(staticOpencodeEntryIds));
    return Object.entries(authFile).map(([providerId, entry]) => {
      const type = this.opencodeEntryType(entry);
      return {
        providerId,
        type,
        importable: (type === 'api' || type === 'wellknown') && isOpencodeProviderId(providerId),
        imported: importedIds.has(providerId),
      };
    });
  }

  /** Stores what an isolated login produced; the login was verified at `verifiedAt`. */
  async createGenerated(
    provider: string,
    label: string,
    entries: ProviderAuthGeneratedEntry[],
    verifiedAt: string,
  ): Promise<ProviderAuthEntryDto[]> {
    this.requireSupportedProvider(provider);
    const created: ProviderAuthEntryDto[] = [];
    for (const entry of entries) {
      const fullLabel = entry.labelSuffix ? `${label} · ${entry.labelSuffix}` : label;
      const stored = await this.storage.createProviderAuthEntry({
        provider,
        kind: entry.kind,
        label: fullLabel.slice(0, 128),
        payload: entry.payload,
        lastVerifiedAt: verifiedAt,
      });
      logger.info({ entryId: stored.id, provider, kind: entry.kind }, 'Stored generated login');
      created.push(this.toDto(stored));
    }
    return created;
  }

  async delete(id: string): Promise<void> {
    await this.storage.deleteProviderAuthEntry(id);
  }

  async checkout(id: string, remoteId: string): Promise<ProviderAuthEntryDto> {
    return this.toDto(await this.storage.checkoutProviderAuthEntry(id, remoteId));
  }

  async release(id: string): Promise<ProviderAuthEntryDto> {
    return this.toDto(await this.storage.releaseProviderAuthEntry(id));
  }

  async rename(id: string, label: string): Promise<ProviderAuthEntryDto> {
    return this.toDto(await this.storage.renameProviderAuthEntry(id, label));
  }

  /** The family entries one remote holds, with their last write-back time; metadata only. */
  async familiesOfRemote(
    remoteId: string,
  ): Promise<Array<{ provider: string; entryId: string; lastWritebackAt: string | null }>> {
    const entries = await this.checkedOutFamilies(remoteId);
    return entries.map((entry) => ({
      provider: entry.provider,
      entryId: entry.id,
      lastWritebackAt: entry.lastWritebackAt,
    }));
  }

  /**
   * Refreshes the entries checked out to that remote from a host's families report. An entry only
   * takes a proven refresh of its own login (`refreshProviderAuthLogin`), so a login that the user
   * made on the VM never replaces a stored one. Never logs content: names and entry ids only.
   *
   * With several held entries for one login file, the file can belong to any of them, so none is
   * written, even if one already has this content. Throws `ProviderAuthNotSavedError` after the
   * other providers are saved. `unsavedLogins` is what only the VM has, with ids for `operationId`;
   * `copies` stores the chosen ones of them as new entries. `keptLogins` counts a provider without
   * a report as `no-login`, so it is only valid for a full report.
   */
  async writeBackFamilies(
    remoteId: string,
    reports: ProviderAuthFamilyReport[],
    operationId: string,
    copies?: LoginCopies,
  ): Promise<{ unsavedLogins: UnsavedLogin[]; keptLogins: KeptLogin[] }> {
    const checkedOut = await this.checkedOutFamilies(remoteId);
    const severalHeld = ambiguousProviders(checkedOut);
    const updated: string[] = [];
    const ambiguous: string[] = [];
    const failed: string[] = [];
    const unsavedLogins: UnsavedLogin[] = [];
    const keptLogins: KeptLogin[] = [];
    for (const entry of checkedOut) {
      if (reports.some((report) => report.provider === entry.provider)) continue;
      const name = await this.storedLoginName(entry);
      keptLogins.push({ entryId: entry.id, name, reason: 'no-login' });
    }

    for (const { provider, files } of reports) {
      if (!PROVIDER_AUTH_ADAPTERS[provider] || !files[0]) continue;
      if (severalHeld.includes(provider)) {
        ambiguous.push(provider);
        continue;
      }
      try {
        const onVm = reportedLogins({ provider, files });
        const held = checkedOut.filter((entry) => entry.provider === provider);
        for (const entry of held) {
          const result = await this.writeBackEntry(remoteId, entry, onVm);
          if (result === 'updated') updated.push(entry.id);
          else if (result !== 'unchanged') keptLogins.push(result);
        }
        if (held.length > 0 && isUnreadableOpencodeFile(provider, onVm)) {
          throw new ConflictError('The login file has another shape.');
        }
        const read = { remoteId, operationId, copies };
        unsavedLogins.push(...(await this.notStored(provider, onVm, read)));
      } catch (error) {
        if (error instanceof VaultUnavailableError) throw error;
        // Only the code: a parse error can quote the login.
        const code = error instanceof AppError ? error.code : undefined;
        logger.warn({ remoteId, provider, code }, 'A login from the VM could not be stored');
        failed.push(provider);
      }
    }

    if (updated.length > 0) {
      logger.info({ remoteId, entryIds: updated }, 'Wrote back refreshed login families');
    }
    if (unsavedLogins.length > 0) {
      const logins = unsavedLogins.map(({ name }) => name);
      logger.warn({ remoteId, logins }, 'The VM has logins that are not stored');
    }
    if (ambiguous.length > 0 || failed.length > 0) {
      throw new ProviderAuthNotSavedError(ambiguous, failed, unsavedLogins, keptLogins);
    }
    return { unsavedLogins, keptLogins };
  }

  /**
   * The reported logins that are lost when the VM's file goes; writes only `copies`. A login
   * that only renewed its access token is not lost, because the stored refresh token still works.
   */
  async loginsOnlyOnVm(
    remoteId: string,
    reports: ProviderAuthFamilyReport[],
    operationId: string,
    copies?: LoginCopies,
  ): Promise<UnsavedLogin[]> {
    const read = { remoteId, operationId, copies };
    const lost: UnsavedLogin[] = [];
    for (const report of reports) {
      const { provider, files } = report;
      if (!PROVIDER_AUTH_ADAPTERS[provider] || !files[0]) continue;
      lost.push(...(await this.notStored(provider, reportedLogins(report), read, sameGrant)));
    }
    return lost;
  }

  /**
   * The logins that no stored entry has, after the chosen ones are stored as new entries;
   * `alsoStored` accepts more than equal content.
   */
  private async notStored(
    provider: string,
    onVm: NamedLogin[],
    { remoteId, operationId, copies }: VmLoginRead,
    alsoStored: typeof sameGrant = () => false,
  ): Promise<UnsavedLogin[]> {
    if (onVm.length === 0) return [];
    const stored: Array<NamedLogin & { entry: ProviderAuthEntry }> = [];
    for (const entry of await this.storage.listProviderAuthEntries()) {
      if (entry.provider !== provider) continue;
      const payload = await this.storage.readProviderAuthPayload(entry.id);
      stored.push(...loginsInPayload(provider, payload).map((login) => ({ ...login, entry })));
    }
    const unsaved: UnsavedLogin[] = [];
    for (const login of onVm) {
      const { name, content } = login;
      const sameName = stored.filter((candidate) => candidate.name === name);
      if (
        sameName.some(
          (candidate) =>
            candidate.content === content || alsoStored(name, candidate.content, content),
        )
      ) {
        continue;
      }
      const id = loginFingerprint(operationId, login);
      const isThis = (other: UnsavedLogin) => other.name === name && other.id === id;
      const copy = copies?.existing.find(isThis);
      const copied = copy && sameName.find(({ entry }) => entry.id === copy.entryId);
      if (copies && copy && copied) {
        // Never a second copy of this login, so no `savable`: a new choice would change nothing.
        if (!(await this.refreshCopy(copies, copy, copied, content))) unsaved.push({ name, id });
        continue;
      }
      const payload = payloadOfLogin(provider, login);
      if (payload && copies?.chosen.some(isThis)) {
        await this.storeCopy(remoteId, copies, { name, id }, provider, payload);
        continue;
      }
      unsaved.push({ name, id, ...(payload && { savable: true as const }) });
    }
    return unsaved;
  }

  /**
   * Whether a full report proves that the VM still has the login of a copy. False when it cannot be
   * told, because the copy can then be the only one.
   */
  async isCopyOnVm(copy: LoginCopy, reports: ProviderAuthFamilyReport[]): Promise<boolean> {
    const provider = providerOfLogin(copy.name);
    const report = reports.find((candidate) => candidate.provider === provider);
    const onVm = report?.files[0] ? reportedLogins(report) : [];
    const login = onVm.find(({ name }) => name === copy.name);
    if (!login) return false;
    const payload = await this.storage.readProviderAuthPayload(copy.entryId);
    const stored = loginsInPayload(provider, payload).find(({ name }) => name === copy.name);
    return (
      stored !== undefined &&
      (stored.content === login.content ||
        sameLogin(copy.name, stored.content, login.content) === 'same')
    );
  }

  private async storeCopy(
    remoteId: string,
    copies: LoginCopies,
    { name, id }: UnsavedLogin,
    provider: string,
    payload: ProviderAuthPayload,
  ): Promise<void> {
    const { name: vmName } = await this.storage.getRemote(remoteId);
    const entry = await this.storage.createProviderAuthEntry({
      provider,
      kind: 'family',
      label: copyLabel(name, vmName, new Date()),
      payload,
    });
    logger.info({ remoteId, entryId: entry.id, login: name }, 'Stored a VM login as a new entry');
    await copies.record({ name, id, entryId: entry.id, updatedAt: entry.updatedAt });
  }

  /** Brings a copy up to date while no VM holds it. False when it does not save `content`. */
  private async refreshCopy(
    copies: LoginCopies,
    copy: LoginCopy,
    { entry, content: seen }: NamedLogin & { entry: ProviderAuthEntry },
    content: string,
  ): Promise<boolean> {
    const outcome = await this.storage.refreshProviderAuthLogin(entry.id, {
      remoteId: null,
      login: copy.name,
      seen,
      content,
    });
    if (outcome === 'kept') return sameGrant(copy.name, seen, content);
    // After a change by the user, the old time stays and marks the entry as changed.
    if (outcome === 'updated' && entry.updatedAt === copy.updatedAt) {
      const { updatedAt } = await this.storage.getProviderAuthEntry(entry.id);
      await copies.record({ ...copy, updatedAt });
    }
    return true;
  }

  private async storedLoginName({ id, provider, payloadKind }: ProviderAuthEntry): Promise<string> {
    if (payloadKind === 'files') return provider;
    try {
      const payload = await this.storage.readProviderAuthPayload(id);
      return loginsInPayload(provider, payload)[0]?.name ?? provider;
    } catch {
      // Only a name for a text: an entry that cannot be read must not stop the save.
      return provider;
    }
  }

  private async writeBackEntry(
    remoteId: string,
    entry: ProviderAuthEntry,
    onVm: NamedLogin[],
  ): Promise<'updated' | 'unchanged' | KeptLogin> {
    const payload = await this.storage.readProviderAuthPayload(entry.id);
    const [stored] = loginsInPayload(entry.provider, payload);
    const name = stored?.name ?? entry.provider;
    const login = onVm.find((candidate) => candidate.name === name);
    if (stored && login) {
      const outcome = await this.storage.refreshProviderAuthLogin(entry.id, {
        remoteId,
        login: name,
        seen: stored.content,
        content: login.content,
      });
      if (outcome !== 'kept') return outcome;
    }
    const other = login || isUnreadableOpencodeFile(entry.provider, onVm);
    return { entryId: entry.id, name, reason: other ? 'other-login' : 'no-login' };
  }

  private async checkedOutFamilies(remoteId: string): Promise<ProviderAuthEntry[]> {
    return (await this.storage.listProviderAuthEntries()).filter(
      (entry) => entry.kind === 'family' && entry.checkedOutRemoteId === remoteId,
    );
  }

  /**
   * Composes the claim's `providerAuth` section: static entries become env
   * vars, Codex/Antigravity families become their login file, and every
   * selected OpenCode entry is merged into one `auth.json`. Duplicate env
   * keys, file paths, or OpenCode provider ids across the selection refuse
   * the whole bundle rather than silently dropping a credential.
   */
  async buildClaimBundle(selection: {
    entryIds: string[];
    homePath: string;
  }): Promise<ProviderAuthClaimBundle> {
    if (!selection.homePath.startsWith('/') || selection.homePath.includes('..')) {
      throw new ValidationError('homePath must be an absolute path inside the VM home.', {
        reason: 'home_path_invalid',
      });
    }
    const bundle: ProviderAuthClaimBundle = { env: {}, files: [] };
    const opencodeAuth: Record<string, unknown> = {};
    const seenIds = new Set<string>();

    for (const entryId of selection.entryIds) {
      if (seenIds.has(entryId)) {
        continue;
      }
      seenIds.add(entryId);
      const entry = await this.storage.getProviderAuthEntry(entryId);
      const payload = await this.storage.readProviderAuthPayload(entryId);
      const spec = this.requireSupportedProvider(entry.provider);

      if (!specAcceptsPayload(spec, payload.payloadKind)) {
        throw new ValidationError(
          `The stored entry for "${entry.provider}" no longer matches its provider shape.`,
          { reason: 'provider_auth_shape_mismatch', entryId },
        );
      }
      switch (payload.payloadKind) {
        case 'env': {
          this.addEnv(bundle, payload.envKey, payload.value, entryId);
          // A static entry may also own a derived login file (e.g. Devin's
          // credentials.toml — the env var alone leaves the CLI logged out).
          if (spec.payloadKind === 'env' && spec.claimFile) {
            this.addFile(
              bundle,
              selection.homePath,
              spec.claimFile.path,
              spec.claimFile.render(payload.value),
              entryId,
            );
          }
          break;
        }
        case 'files': {
          if (spec.payloadKind !== 'files') {
            throw new ValidationError(
              `The stored entry for "${entry.provider}" no longer matches its provider shape.`,
              { reason: 'provider_auth_shape_mismatch', entryId },
            );
          }
          this.addFile(bundle, selection.homePath, spec.filePath, payload.content, entryId);
          break;
        }
        case 'opencode-entry':
        case 'opencode-entries': {
          for (const [providerId, auth] of Object.entries(opencodeEntries(payload))) {
            if (Object.hasOwn(opencodeAuth, providerId)) {
              throw new ValidationError(`OpenCode provider id "${providerId}" is selected twice.`, {
                reason: 'opencode_provider_id_duplicate',
                entryId,
              });
            }
            opencodeAuth[providerId] = auth;
          }
          break;
        }
      }
    }

    if (Object.keys(opencodeAuth).length > 0) {
      this.addFile(
        bundle,
        selection.homePath,
        OPENCODE_AUTH_FILE_PATH,
        `${JSON.stringify(opencodeAuth, null, 2)}\n`,
        'opencode-composed',
      );
    }
    return bundle;
  }

  private addEnv(
    bundle: ProviderAuthClaimBundle,
    envKey: string,
    value: string,
    entryId: string,
  ): void {
    if (bundle.env[envKey] !== undefined) {
      throw new ValidationError(`Environment key "${envKey}" is selected twice.`, {
        reason: 'provider_auth_env_duplicate',
        entryId,
      });
    }
    bundle.env[envKey] = value;
  }

  private addFile(
    bundle: ProviderAuthClaimBundle,
    homePath: string,
    relativePath: string,
    content: string,
    entryId: string,
  ): void {
    const path = join(homePath, relativePath);
    if (bundle.files.some((file) => file.path === path)) {
      throw new ValidationError(`File "${relativePath}" is selected twice.`, {
        reason: 'provider_auth_file_duplicate',
        entryId,
      });
    }
    const file: ProviderAuthClaimFile = {
      path,
      mode: '0600',
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
    };
    bundle.files.push(file);
  }

  /** The provider enum is the registered adapter set, nothing else. */
  private requireSupportedProvider(provider: string): ProviderAuthAdapterSpec {
    if (!this.adapters.isSupported(provider)) {
      throw new ValidationError(`Provider "${provider}" is not supported.`, {
        reason: 'provider_not_supported',
        supported: this.adapters.getSupportedProviders(),
      });
    }
    const spec = PROVIDER_AUTH_ADAPTERS[provider.toLowerCase()];
    if (!spec) {
      throw new ValidationError(`Provider "${provider}" has no auth storage shape.`, {
        reason: 'provider_auth_shape_missing',
      });
    }
    return spec;
  }

  /** Only `api`, `wellknown`, and `oauth` are known login types; everything else maps to `other`. */
  private opencodeEntryType(entry: unknown): OpencodeLoginDto['type'] {
    if (!isPlainRecord(entry)) return 'other';
    const type = entry.type;
    if (type === 'api' || type === 'wellknown' || type === 'oauth') return type;
    return 'other';
  }

  private toDto(entry: ProviderAuthEntry): ProviderAuthEntryDto {
    const { payloadCiphertext: _payloadCiphertext, ...metadata } = entry;
    return metadata;
  }
}

/** `loginsInFile` names such a file by the provider alone; any OpenCode login can be in it. */
function isUnreadableOpencodeFile(provider: string, onVm: NamedLogin[]): boolean {
  return provider === 'opencode' && onVm.some(({ name }) => name === provider);
}

/** The payload of a new entry for a login of a VM; null when its content is not readable. */
function payloadOfLogin(
  provider: string,
  { name, content }: NamedLogin,
): ProviderAuthPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isPlainRecord(value)) return null;
  if (PROVIDER_AUTH_ADAPTERS[provider]?.payloadKind === 'files') {
    return { payloadKind: 'files', content };
  }
  const providerId = name.slice(provider.length + 1);
  return isOpencodeProviderId(providerId)
    ? { payloadKind: 'opencode-entry', providerId, entry: value }
    : null;
}

/** Cuts the text before the time, because the time tells two copies of one login apart. */
function copyLabel(login: string, vmName: string, at: Date): string {
  const time = ` · ${at.toISOString().slice(0, 19).replace('T', ' ')}`;
  return (
    `${login.replace(':', ' ')} · saved from ${vmName}`.slice(
      0,
      PROVIDER_AUTH_LABEL_MAX_LENGTH - time.length,
    ) + time
  );
}

function reportedLogins({ provider, files }: ProviderAuthFamilyReport): NamedLogin[] {
  return loginsInFile(provider, Buffer.from(files[0].contentBase64, 'base64').toString('utf8'));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
