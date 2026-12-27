import { RemoteApiKeyService } from '../auth/remote-api-key.service';
import {
  HOST_API_KEY_REJECTED,
  HOST_API_KEY_REJECTED_MESSAGE,
  hashHostApiKey,
} from '../host-api-key';
import { dockerStep } from './docker.step';
import { Inject, Injectable, Optional } from '@nestjs/common';
import * as semver from 'semver';
import { getAppVersion } from '../../../common/app-version';
import { AppError, ConflictError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import {
  PROVIDER_AUTH_VERIFY,
  type ProviderAuthClaimBundle,
  type ProviderAuthClaimFile,
} from '../../provider-auth/provider-auth-adapters';
import { ProviderAuthGeneratorService } from '../../provider-auth/provider-auth-generator.service';
import { ProviderAuthVaultService } from '../../provider-auth/provider-auth-vault.service';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import {
  REMOTE_HEALTH_PORT,
  type RemoteHealthPort,
  type RemoteHealthState,
} from '../ports/remote-health.port';
import {
  RemoteHostClient,
  RemoteHostRequestError,
  type HostClaimOutcome,
  type HostProviderVerify,
} from './remote-host.client';
import { requireRemoteAddress } from '../remote-address';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import {
  DEFAULT_REMOTE_OPERATION_TIMING,
  REMOTE_OPERATION_TIMING,
  sleep,
  type RemoteOperationTiming,
} from './remote-operation.timing';
import {
  stepStarted,
  type RemoteOperationDefinition,
  type RemoteOperationStepDefinition,
  type RemoteOperationStepRun,
} from './remote-operation.types';
import { buildGlobalGitConfigClaimFile } from './git-global-config';
import { isSupportedHostImage, unsupportedHostImageMessage } from '../host-image';
import { resolveHostUpdateTarget, waitForHostVersion } from './update-host.operation';
import { reportedVmUserMismatch, vmUserWarning } from '../vm-user-identity';

const logger = createLogger('ClaimOperation');

/** The bootstrap's rules (`apps/host-bootstrap/lib/validate.js`), checked before anything else. */
export const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
export const HOME_ROOTS = ['/home/', '/Users/', '/var/home/'];

export const PROVIDER_AUTH_CHOICES = ['reuse', 'generate', 'skip'] as const;
export type ProviderAuthChoice = (typeof PROVIDER_AUTH_CHOICES)[number];

/** What the claim knows about one provider; never holds credentials. */
export interface ClaimProviderState {
  choice: ProviderAuthChoice;
  /** The chosen entry of a `reuse` choice. */
  entryId?: string;
  /** Entries resolved for this claim; families among them are checked out to the remote. */
  entryIds?: string[];
  /** Families this claim checked out, released again by a cancel or a re-auth. */
  checkedOut?: string[];
  /** The isolated login of a `generate` choice; the UI attaches to `sessionId`. */
  generationId?: string;
  sessionId?: string;
  opencodeProviderIds?: string[];
}

export interface ClaimDetails {
  joinRequestId?: string;
  installDocker?: boolean;
  sshPublicKeys?: string[];
  /** Where the VM's bootstrap answers before the claim. */
  bootstrapUrl: string;
  /**
   * The VM certificate (PEM) approved for this setup through a trusted
   * channel. Retries reuse it and never read it from the network again.
   */
  tlsCertificate?: string;
  userName: string;
  homePath: string;
  /** This PC's uid, asked of the VM when free; an old bootstrap drops it. */
  uid?: number;
  gid?: number;
  /** The version the VM installs with the claim. Fixed once the VM may have accepted a claim. */
  version: string;
  /**
   * The version that this Reset asked the VM to install. Saved before the request, so a later
   * run first waits for an update that can still be running.
   */
  hostUpdateRequested?: string;
  /** What the user must still do, because the VM runs another version than this PC. */
  versionNote?: string;
  port: number;
  providerAuth: Record<string, ClaimProviderState>;
  /** Families that the VM row held before this setup took any; a cancel gives them back. */
  heldBefore?: string[];
  /** The VM accepted the claim; later provider logins go to its host route. */
  claimed?: boolean;
  /** Providers whose login failed the host check; a retry resolves only these. */
  reauth?: string[];
  verified?: Record<string, HostProviderVerify>;
  /** What the last bundle contained: env keys and file paths, no values. */
  bundleSummary?: { envKeys: string[]; files: string[] };
}

/**
 * Claims an unclaimed host VM for this home: resolves the chosen provider
 * logins, sends them with the claim, checks each login on the host, and
 * registers the remote. The claim bundle is built in memory and sent once;
 * it is never persisted in the operation.
 */
@Injectable()
export class ClaimOperation implements RemoteOperationDefinition {
  readonly kind = 'claim' as const;
  readonly steps: readonly RemoteOperationStepDefinition[];
  private readonly bundles = new Map<string, ProviderAuthClaimBundle>();
  private readonly joinNonces = new Map<string, string>();
  /** Isolated logins a resolve step is waiting on, by operation. */
  private readonly waiting = new Map<string, Set<string>>();
  private readonly timing: RemoteOperationTiming;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly host: RemoteHostClient,
    private readonly vault: ProviderAuthVaultService,
    private readonly generator: ProviderAuthGeneratorService,
    private readonly processExecutor: ProcessExecutor,
    private readonly apiKeys: RemoteApiKeyService,
    @Optional() @Inject(REMOTE_OPERATION_TIMING) timing: RemoteOperationTiming | null = null,
  ) {
    this.timing = timing ?? DEFAULT_REMOTE_OPERATION_TIMING;
    const docker = dockerStep(this.host, this.timing);
    this.steps = [
      { id: 'preflight', label: 'Check the VM', run: (c) => this.preflight(c) },
      {
        id: 'provider_auth_resolve',
        label: 'Prepare the logins',
        run: (c) => this.resolveProviderAuth(c),
      },
      { id: 'build_bundle', label: 'Package the logins', run: (c) => this.buildBundle(c) },
      { id: 'claim', label: 'Set up the VM and start DevChain', run: (c) => this.claim(c) },
      {
        id: 'verify_providers',
        label: 'Test the logins on the VM (Antigravity and Copilot make one model call)',
        run: (c) => this.verifyProviders(c),
      },
      {
        id: 'ssh_keys',
        label: 'Add your SSH key',
        skip: (details) => !(details as unknown as ClaimDetails).sshPublicKeys?.length,
        run: async ({ operation, details }) => {
          const keys = (details as unknown as ClaimDetails).sshPublicKeys ?? [];
          if (keys.length > 0) await this.host.applySshKeys(operation.remoteId, keys);
        },
      },
      { id: 'register_remote', label: 'Add the VM to this PC', run: (c) => this.registerRemote(c) },
      { ...docker, run: (c) => this.installDocker(c, docker) },
    ];
  }

  forget(operationId: string): void {
    this.bundles.delete(operationId);
    this.joinNonces.delete(operationId);
  }

  seedJoinNonce(operationId: string, nonce: string): void {
    this.joinNonces.set(operationId, nonce);
  }

  hasJoinNonce(operationId: string): boolean {
    return this.joinNonces.has(operationId);
  }

  /** Ends the logins the resolve step waits on; the step then fails and the cancel proceeds. */
  async interrupt(operationId: string): Promise<void> {
    for (const generationId of this.waiting.get(operationId) ?? []) {
      await this.generator.cancel(generationId).catch(() => undefined);
    }
  }

  assertCancellable(operation: RemoteOperation): void {
    if (stepStarted(operation, 'claim')) {
      throw new ConflictError('The VM may already be claimed; retry the operation instead.', {
        code: 'REMOTE_OPERATION_NOT_CANCELLABLE',
        operationId: operation.id,
      });
    }
  }

  retryFrom(operation: RemoteOperation): string | null {
    const failed = operation.steps.find((step) => step.state === 'failed');
    const reauth = (operation.details as Partial<ClaimDetails>).reauth ?? [];
    return failed?.id === 'verify_providers' && reauth.length > 0 ? 'provider_auth_resolve' : null;
  }

  /** Stops the isolated logins of this claim and gives the row the families it held before. */
  async rollback(operation: RemoteOperation): Promise<void> {
    this.bundles.delete(operation.id);
    const { providerAuth, heldBefore } = operation.details as unknown as ClaimDetails;
    const states = Object.values(providerAuth ?? {});
    for (const { generationId } of states) {
      if (generationId) await this.generator.cancel(generationId).catch(() => undefined);
    }
    // The row is read, not `checkedOut`: a crash can lose the record of a finished checkout.
    const acquired = heldBefore
      ? (await this.vault.familiesOfRemote(operation.remoteId))
          .map(({ entryId }) => entryId)
          .filter((entryId) => !heldBefore.includes(entryId))
      : states.flatMap(({ checkedOut }) => checkedOut ?? []);
    for (const entryId of acquired) await this.vault.release(entryId).catch(() => undefined);
    for (const entryId of heldBefore ?? []) {
      try {
        await this.vault.checkout(entryId, operation.remoteId);
      } catch (error) {
        const code = error instanceof AppError ? (error.details?.code ?? error.code) : undefined;
        logger.warn(
          { operationId: operation.id, entryId, code },
          'A login that the VM held before this setup could not be given back',
        );
      }
    }
  }

  private async preflight({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const claim = details as unknown as ClaimDetails;
    if (!USER_NAME.test(claim.userName)) {
      throw refused('CLAIM_USER_NAME_INVALID', `"${claim.userName}" is not a valid user name.`);
    }
    if (!HOME_ROOTS.some((root) => claim.homePath.startsWith(root))) {
      throw refused(
        'CLAIM_HOME_PATH_INVALID',
        `The home path must be under ${HOME_ROOTS.join(', ')}.`,
      );
    }
    const runtime = await this.host.runtimeAt(
      claim.bootstrapUrl,
      await this.certificateFor(operation, claim),
    );
    if (claim.joinRequestId && claim.claimed && runtime.version === claim.version) return;
    if (runtime.state !== 'unclaimed') {
      throw refused(
        'VM_NOT_UNCLAIMED',
        runtime.version
          ? `The VM already runs DevChain ${runtime.version}; it is claimed.`
          : 'The address does not answer as an unclaimed DevChain host VM.',
      );
    }
    const imageVersion = runtime.imageVersion ?? null;
    if (!isSupportedHostImage(imageVersion)) {
      throw refused('HOST_IMAGE_UNSUPPORTED', unsupportedHostImageMessage(imageVersion));
    }
    logger.info({ operationId: operation.id, imageVersion }, 'Unclaimed VM checked');
  }

  private async resolveProviderAuth(run: RemoteOperationStepRun): Promise<void> {
    const claim = run.details as unknown as ClaimDetails;
    if (!claim.claimed && !claim.heldBefore) {
      const held = await this.vault.familiesOfRemote(run.operation.remoteId);
      // Saved before the first checkout, so a cancel after a crash still knows the old logins.
      await run.progress({ heldBefore: held.map(({ entryId }) => entryId) }, { durable: true });
    }
    for (const provider of this.targets(claim)) {
      const state = claim.providerAuth[provider];
      if (claim.reauth?.includes(provider)) {
        await this.releaseCheckedOut(state);
        state.entryIds = undefined;
        if (state.choice === 'generate' && state.generationId) {
          // A finished login from before the check is replaced by a new one.
          state.generationId = undefined;
          state.sessionId = undefined;
        }
      }
      if (state.choice === 'reuse') {
        await this.resolveReuse(run.operation, provider, state);
      } else if (state.choice === 'generate') {
        await this.resolveGenerate(run, provider, state);
      }
      if (provider === 'opencode' && state.entryIds) {
        state.opencodeProviderIds = await this.vault.opencodeProviderIds(state.entryIds);
      }
    }
    if (!claim.claimed) await this.releaseReplaced(run.operation.remoteId, claim);
  }

  /**
   * Frees the row's families that this setup does not use. It runs after every choice is
   * resolved, so a failed login leaves the old one in place.
   */
  private async releaseReplaced(remoteId: string, claim: ClaimDetails): Promise<void> {
    const chosen = new Set(
      Object.values(claim.providerAuth)
        .filter(({ choice }) => choice !== 'skip')
        .flatMap(claimEntryIds),
    );
    for (const { entryId } of await this.vault.familiesOfRemote(remoteId)) {
      if (!chosen.has(entryId)) await this.vault.release(entryId);
    }
  }

  private async resolveReuse(
    operation: RemoteOperation,
    provider: string,
    state: ClaimProviderState,
  ): Promise<void> {
    const entryIds = claimEntryIds(state);
    if (entryIds.length === 0)
      throw refused('PROVIDER_AUTH_ENTRY_MISSING', `No login chosen for ${provider}.`);
    for (const entryId of entryIds) {
      const entry = await this.vault.get(entryId);
      if (entry.provider !== provider) {
        throw refused(
          'PROVIDER_AUTH_PROVIDER_MISMATCH',
          `The login "${entry.label}" belongs to ${entry.provider}, not ${provider}.`,
        );
      }
      if (entry.kind === 'family')
        await this.checkout(operation, provider, state, entryId, entry.label);
    }
    state.entryIds = entryIds;
  }

  /** Starts, or after a restart resumes, the isolated login and waits for its outcome. */
  private async resolveGenerate(
    run: RemoteOperationStepRun,
    provider: string,
    state: ClaimProviderState,
  ): Promise<void> {
    if (state.entryIds) return;
    let generation = state.generationId ? this.findGeneration(state.generationId) : null;
    if (!generation) {
      const remote = await this.storage.getRemote(run.operation.remoteId);
      generation = await this.generator.start(provider, `${remote.name} ${provider}`);
      state.generationId = generation.id;
      state.sessionId = generation.sessionId;
      await run.progress({ providerAuth: (run.details as unknown as ClaimDetails).providerAuth });
    }
    const waiting = this.waiting.get(run.operation.id) ?? new Set<string>();
    this.waiting.set(run.operation.id, waiting.add(generation.id));
    try {
      while (!generation.finishedAt) {
        await sleep(this.timing.pollIntervalMs);
        generation = this.generator.get(generation.id);
      }
    } finally {
      waiting.delete(generation.id);
      if (waiting.size === 0) this.waiting.delete(run.operation.id);
    }
    if (generation.state !== 'stored') {
      state.generationId = undefined;
      state.sessionId = undefined;
      throw refused(
        'PROVIDER_AUTH_GENERATION_FAILED',
        `The ${provider} login ended ${generation.state}${generation.error ? `: ${generation.error}` : '.'}`,
      );
    }
    for (const entry of generation.entries) {
      if (entry.kind === 'family') {
        await this.checkout(run.operation, provider, state, entry.id, entry.label);
      }
    }
    state.entryIds = generation.entries.map((entry) => entry.id);
  }

  private findGeneration(id: string) {
    try {
      return this.generator.get(id);
    } catch {
      // Generations live in memory; after a restart the login starts over.
      return null;
    }
  }

  private async checkout(
    operation: RemoteOperation,
    provider: string,
    state: ClaimProviderState,
    entryId: string,
    label: string,
  ): Promise<void> {
    try {
      await this.vault.checkout(entryId, operation.remoteId);
    } catch (error) {
      const holder =
        error instanceof AppError
          ? (error.details?.checkedOutRemoteId as string | undefined)
          : undefined;
      if (!holder) throw error;
      const name = await this.storage
        .getRemote(holder)
        .then((remote) => remote.name)
        .catch(() => holder);
      throw refused(
        'PROVIDER_AUTH_ALREADY_CHECKED_OUT',
        `The ${provider} login "${label}" is in use by remote "${name}". Release it there or choose another login.`,
        { entryId, checkedOutRemoteId: holder, checkedOutRemoteName: name },
      );
    }
    state.checkedOut = [...new Set([...(state.checkedOut ?? []), entryId])];
  }

  private async releaseCheckedOut(state: ClaimProviderState): Promise<void> {
    for (const entryId of state.checkedOut ?? []) {
      await this.vault.release(entryId).catch(() => undefined);
    }
    state.checkedOut = [];
  }

  private async buildBundle({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const bundle = await this.bundleFor(details as unknown as ClaimDetails);
    this.bundles.set(operation.id, bundle);
    (details as unknown as ClaimDetails).bundleSummary = {
      envKeys: Object.keys(bundle.env),
      files: bundle.files.map((file) => file.path),
    };
  }

  private async claim({ operation, details, progress }: RemoteOperationStepRun): Promise<void> {
    const claim = details as unknown as ClaimDetails;
    // Rebuilt after a restart: the vault holds the same entries.
    const bundle = this.bundles.get(operation.id) ?? (await this.bundleFor(claim));
    try {
      if (claim.claimed) {
        await this.host.applyProviderAuth(operation.remoteId, bundle);
        return;
      }
      let outcome: HostClaimOutcome = 'starting';
      const nonce = claim.joinRequestId ? this.joinNonces.get(operation.id) : undefined;
      if (claim.joinRequestId && !nonce)
        throw refused(
          'SSH_CREDENTIALS_REQUIRED',
          'Reconnect over SSH to resume the join reservation before claiming.',
        );
      const certificate = await this.certificateFor(operation, claim);
      const version = getAppVersion();
      if (claim.version !== version) {
        // Any other answer can mean that the VM already installs, or runs, the saved version.
        const runtime = await this.host
          .runtimeAt(claim.bootstrapUrl, certificate)
          .catch(() => null);
        if (runtime?.state === 'unclaimed') await progress({ version }, { durable: true });
      }
      try {
        const apiKey = await this.apiKeys.getOrCreate(operation.remoteId);
        const keyFile = hostApiKeyFile(claim.homePath, apiKey);
        const gitConfig = await this.gitConfigFile(claim.homePath);
        outcome = await this.host.claim(
          claim.bootstrapUrl,
          certificate,
          {
            userName: claim.userName,
            homePath: claim.homePath,
            ...(claim.uid !== undefined ? { uid: claim.uid } : {}),
            ...(claim.gid !== undefined ? { gid: claim.gid } : {}),
            version: claim.version,
            port: claim.port,
            ...(nonce ? { nonce } : {}),
            providerAuth: {
              ...bundle,
              files: [...bundle.files, ...(gitConfig ? [gitConfig] : []), keyFile],
            },
          },
          apiKey,
        );
      } catch (error) {
        if (!(error instanceof RemoteHostRequestError) || error.status !== null) throw error;
      }
      if (outcome !== 'claimed') await this.waitWhileInstalling(claim.bootstrapUrl, certificate);
      const remote = await this.storage.getRemote(operation.remoteId);
      // A refused claim can be this claim's own earlier attempt, still installing
      // or answered after a restart; only another DevChain version proves otherwise.
      const address = requireRemoteAddress(remote);
      const answer = await this.waitForDevChain(address, certificate, claim.version);
      if (answer !== 'ready') {
        throw answer === 'other_version' || outcome === 'already_claimed'
          ? refused('VM_ALREADY_CLAIMED', 'The VM is already claimed by someone else.')
          : refused('HOST_START_TIMEOUT', `DevChain did not answer on ${address} after the claim.`);
      }
      claim.claimed = true;
      this.joinNonces.delete(operation.id);
    } finally {
      this.bundles.delete(operation.id);
    }
  }

  private async certificateFor(operation: RemoteOperation, claim: ClaimDetails): Promise<string> {
    return claim.tlsCertificate ?? (await this.host.certificateOf(operation.remoteId));
  }

  /**
   * The claim request gets no answer once Node's fetch has waited 300 s for
   * headers, while the bootstrap keeps installing. It reports `claiming` on
   * its own port until the handover, when it stops listening.
   */
  private async waitWhileInstalling(bootstrapUrl: string, certificate: string): Promise<void> {
    const deadline = Date.now() + this.timing.claimInstallTimeoutMs;
    let installing = false;
    while (Date.now() < deadline) {
      const runtime = await this.host.runtimeAt(bootstrapUrl, certificate).catch(() => null);
      if (runtime?.state === 'claiming') {
        installing = true;
      } else if (installing && runtime?.state === 'unclaimed') {
        // A failed bootstrap claim resets to `unclaimed`; waiting for DevChain would be pointless.
        throw refused(
          'CLAIM_INSTALL_FAILED',
          'The VM stopped the install: its bootstrap reports no claim in progress. See `journalctl -u devchain-bootstrap` on the VM, then retry.',
        );
      } else {
        return;
      }
      await sleep(this.timing.pollIntervalMs);
    }
  }

  private async gitConfigFile(homePath: string): Promise<ProviderAuthClaimFile | null> {
    // The file can hold secrets; only its outcome is logged, never its content.
    const file = await buildGlobalGitConfigClaimFile(this.processExecutor, homePath);
    if (file === null) {
      logger.info('git config: not set on this PC; the VM gets none');
      return null;
    }

    logger.info('git config: sent');
    return file;
  }

  private async waitForDevChain(
    baseUrl: string,
    certificate: string,
    version: string,
  ): Promise<'ready' | 'other_version' | 'timeout'> {
    const deadline = Date.now() + this.timing.claimStartTimeoutMs;
    for (;;) {
      const runtime = await this.host.runtimeAt(baseUrl, certificate).catch(() => null);
      if (runtime?.version === version) return 'ready';
      if (runtime?.version) return 'other_version';
      if (Date.now() >= deadline) return 'timeout';
      await sleep(this.timing.pollIntervalMs);
    }
  }

  private async verifyProviders({ operation, details }: RemoteOperationStepRun): Promise<void> {
    const claim = details as unknown as ClaimDetails;
    const verified: Record<string, HostProviderVerify> = { ...claim.verified };
    const failed: string[] = [];
    for (const provider of this.targets(claim)) {
      if (!PROVIDER_AUTH_VERIFY[provider]) continue;
      const result = await this.host.verifyProviderAuth(
        operation.remoteId,
        provider,
        claim.providerAuth[provider].opencodeProviderIds ?? [],
      );
      verified[provider] = result;
      if (!result.ok) failed.push(provider);
    }
    claim.verified = verified;
    claim.reauth = failed;
    if (failed.length > 0) {
      const reasons = failed.map(
        (provider) => `${provider}: ${verified[provider].hint ?? 'failed'}`,
      );
      throw refused(
        'PROVIDER_AUTH_VERIFY_FAILED',
        `Login check failed on the VM (${reasons.join('; ')}). Re-authenticate: a retry prepares the login again for ${failed.join(', ')} only.`,
        { providers: failed },
      );
    }
  }

  private async registerRemote(run: RemoteOperationStepRun): Promise<void> {
    const claim = run.details as unknown as ClaimDetails;
    let health: RemoteHealthState;
    if (reconnectsProjects(run)) {
      health = await this.installHomeVersion(run);
    } else {
      health = await this.health.refresh(run.operation.remoteId);
      assertAnswered(health);
      noteVersion(claim, health.versionMatches ? null : health.version, health.docker);
    }
    const mismatch = reportedVmUserMismatch(health);
    if (mismatch) await run.progress({ dockerUserWarning: vmUserWarning(mismatch) });
  }

  /**
   * Brings the new VM of a Reset to this PC's version. Only a Reset does this: it holds the VM
   * alone, so no project on it can lose its agents to the restart.
   */
  private async installHomeVersion({
    operation,
    details,
    progress,
  }: RemoteOperationStepRun): Promise<RemoteHealthState> {
    const { remoteId } = operation;
    if ((details as unknown as ClaimDetails).hostUpdateRequested) {
      await this.waitWhileUpdating(remoteId);
    }
    const health = await this.health.refresh(remoteId);
    assertAnswered(health);
    if (health.versionMatches) return health;
    const { version, npmRegistry } = resolveHostUpdateTarget();
    const running = semver.parse(health.version);
    const wanted = semver.parse(version);
    if (!running || !wanted) throw otherVersion(health.version);
    if (semver.compareBuild(running, wanted) > 0) {
      throw refused(
        'REMOTE_VERSION_NEWER',
        `DevChain on the VM is newer (${health.version}) than on this PC (${version}). Update DevChain on this PC, then retry.`,
      );
    }
    await progress({ hostUpdateRequested: version }, { durable: true });
    const { outcome, registryIgnored } = await this.host.requestHostUpdate(
      remoteId,
      version,
      npmRegistry,
    );
    logger.info(
      { operationId: operation.id, version, outcome, registryIgnored },
      'Host update requested by a reset',
    );
    const updated = await waitForHostVersion({
      host: this.host,
      health: this.health,
      timing: this.timing,
      remoteId,
      version,
      registryIgnored,
    });
    assertAnswered(updated);
    return updated;
  }

  /**
   * Waits for an update that an earlier run requested. After the time limit the caller goes on:
   * a stale status must not block the Reset, and the VM refuses a second update while one runs.
   */
  private async waitWhileUpdating(remoteId: string): Promise<void> {
    const deadline = Date.now() + this.timing.hostUpdateTimeoutMs;
    // The VM does not answer while it restarts, but a VM that is gone must not hold the step.
    let silentUntil = Date.now() + this.timing.claimStartTimeoutMs;
    while (Date.now() < deadline) {
      const answer = await this.host.hostUpdateStatus(remoteId).then(
        (status) => ({ state: status?.state }),
        () => null,
      );
      if (answer && !(answer.state && UPDATE_RUNNING.has(answer.state))) return;
      if (answer) silentUntil = Date.now() + this.timing.claimStartTimeoutMs;
      else if (Date.now() >= silentUntil) return;
      await sleep(this.timing.pollIntervalMs);
    }
  }

  /**
   * The Docker install restarts DevChain on the VM without a lock of its projects, and a project
   * can be connected while a setup is open. So a setup leaves it to the Update of the VM when
   * the versions differ.
   */
  private async installDocker(
    run: RemoteOperationStepRun,
    docker: RemoteOperationStepDefinition,
  ): Promise<void | 'skipped'> {
    const claim = run.details as unknown as ClaimDetails;
    // With no version change since the claim, the step runs without a further request.
    const sameVersion =
      claim.version === getAppVersion() && !claim.hostUpdateRequested && !claim.versionNote;
    if (claim.installDocker !== true || sameVersion) return docker.run(run);
    const { remoteId } = run.operation;
    // The VM runs one job at a time, so an update would be refused during this one.
    await this.waitWhileInstallingDocker(remoteId);
    if (reconnectsProjects(run)) {
      await this.installHomeVersion(run);
      return docker.run(run);
    }
    const runtime = await this.host.remoteRuntime(remoteId);
    if (!runtime.version) throw otherVersion(null);
    const matches = runtime.version === getAppVersion();
    noteVersion(claim, matches ? null : runtime.version, runtime.docker);
    return matches || dockerUsable(runtime.docker) ? docker.run(run) : 'skipped';
  }

  private async waitWhileInstallingDocker(remoteId: string): Promise<void> {
    const deadline = Date.now() + this.timing.hostUpdateTimeoutMs;
    while (Date.now() < deadline) {
      const status = await this.host.dockerStatus(remoteId).catch(() => null);
      if (!status || status.state === 'done' || status.state === 'failed') return;
      await sleep(this.timing.pollIntervalMs);
    }
  }

  /** Every provider with a login, or only those a failed check sent back. */
  private targets(claim: ClaimDetails): string[] {
    const chosen = Object.entries(claim.providerAuth)
      .filter(([, state]) => state.choice !== 'skip')
      .map(([provider]) => provider);
    return claim.reauth?.length
      ? chosen.filter((provider) => claim.reauth!.includes(provider))
      : chosen;
  }

  private bundleFor(claim: ClaimDetails): Promise<ProviderAuthClaimBundle> {
    const entryIds = this.targets(claim).flatMap(
      (provider) => claim.providerAuth[provider].entryIds ?? [],
    );
    return this.vault.buildClaimBundle({ entryIds, homePath: claim.homePath });
  }
}

const UPDATE_RUNNING: ReadonlySet<string> = new Set([
  'pending',
  'installing',
  'installing_clis',
  'restarting',
]);

/** A Reset that connects projects to its new VM again. */
function reconnectsProjects({ operation, details }: RemoteOperationStepRun): boolean {
  const { projectIds } = details as { projectIds?: string[] };
  return operation.kind === 'reset_vm' && !!projectIds?.length;
}

/** Refuses a VM that is offline, reports no version or refuses this PC's API key. */
function assertAnswered(health: RemoteHealthState): void {
  if (!health.online) {
    throw refused(
      'REMOTE_NOT_HEALTHY',
      `The remote does not answer: ${health.error ?? 'offline'}.`,
    );
  }
  if (health.apiKeyRejected) throw refused(HOST_API_KEY_REJECTED, HOST_API_KEY_REJECTED_MESSAGE);
  if (!health.versionMatches && !health.version) throw otherVersion(null);
}

function otherVersion(version: string | null): RemoteOperationStepRefusedError {
  return refused(
    'REMOTE_NOT_HEALTHY',
    `The remote runs version ${version ?? 'unknown'}, which differs from this instance.`,
  );
}

function dockerUsable(docker: RemoteHealthState['docker']): boolean {
  return !!docker?.installed && docker.userInGroup;
}

/** `vmVersion` is null while the VM runs this PC's version. */
function noteVersion(
  claim: ClaimDetails,
  vmVersion: string | null,
  docker: RemoteHealthState['docker'],
): void {
  if (vmVersion === null) {
    delete claim.versionNote;
    return;
  }
  const update = `The VM runs DevChain ${vmVersion}. Update it to ${getAppVersion()} before you connect a project.`;
  claim.versionNote =
    claim.installDocker && !dockerUsable(docker)
      ? `${update} Docker is not installed yet. Select Install Docker in the menu of the VM: it updates DevChain and installs Docker.`
      : update;
}

/** The entries a provider's choice names; older records carry a single `entryId`. */
export function claimEntryIds(state: ClaimProviderState): string[] {
  return state.entryIds?.length ? state.entryIds : state.entryId ? [state.entryId] : [];
}

export function refused(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): RemoteOperationStepRefusedError {
  return new RemoteOperationStepRefusedError(code, message, details);
}

/** The claim file that gives the host the digest of its API key; the key itself stays on this PC. */
function hostApiKeyFile(homePath: string, apiKey: string): ProviderAuthClaimFile {
  return {
    path: `${homePath}/.devchain/host-api-key`,
    contentBase64: Buffer.from(`${hashHostApiKey(apiKey)}\n`).toString('base64'),
    mode: '0600',
  };
}
