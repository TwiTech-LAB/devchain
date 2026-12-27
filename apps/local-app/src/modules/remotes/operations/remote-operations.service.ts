import type { DockerSelection } from '../docker/docker-plan.dto';
import {
  shareFolderOperationDetails,
  type ShareFolderRequestInput,
} from './share-folder.operation';
import { assertNoOpenShareOperation } from './share-operation-lock';
import { REMOTE_HEALTH_PORT, type RemoteHealthPort } from '../ports/remote-health.port';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { getAppVersion } from '../../../common/app-version';
import { getEnvConfig } from '../../../common/config/env.config';
import { ConflictError, ValidationError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { PROVIDER_AUTH_LOGIN_ADAPTERS } from '../../provider-auth/provider-auth-adapters';
import { ProviderAuthVaultService } from '../../provider-auth/provider-auth-vault.service';
import { ProviderAdapterFactory } from '../../providers/adapters/provider-adapter.factory';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type ProjectStorage,
  type RemoteStorage,
} from '../../storage/interfaces/storage.interface';
import type {
  Remote,
  RemoteOperation,
  RemoteOperationState,
} from '../../storage/models/domain.models';
import { BASE_URL_MESSAGE, normalizeRemoteBaseUrl } from '../dtos/remote.dto';
import { RemotesService } from '../services/remotes.service';
import {
  assertClaimableIdentity,
  claimIdentityMismatch,
  CLAIM_IDENTITY_KINDS,
} from '../home-identity';
import type { ClaimDetails, ClaimProviderState } from './claim.operation';
import type { DetachDetails } from './detach.operation';
import type { FinalLoginPullDetails } from './final-login-pull';
import type { DockerCopyBackRequest } from '../docker/docker-copy-back.dto';
import type {
  UpdateLoginsData,
  ClaimRemoteData,
  InstallHostData,
  ProviderAuthSelection,
  DisconnectAllData,
} from './remote-operation.dto';
import { RemoteOperationRunner } from './remote-operation.runner';
import {
  HOST_LIFECYCLE_KINDS,
  VM_LIFECYCLE_KINDS,
  type RemoteOperationView,
} from './remote-operation.types';
import { requireRemoteAddress, stripIpv6Brackets } from '../remote-address';
import type { UpdateLoginsDetails } from './update-logins.operation';
import { resolveHostUpdateTarget, type UpdateHostDetails } from './update-host.operation';
import { InstallHostOperation, type InstallHostDetails } from './install-host.operation';
import { SshKeyService } from '../host-install/ssh-key.service';
import { ConnectChoicesStore } from '../connect-choices.store';
import { RemoteFileSyncService } from '../sync/remote-file-sync.service';
import type { ForceSyncSource } from './remote-operation.dto';
import { GitOwnerStore } from '../git-owner.store';
import { HomeGitWriteService } from '../git-writes/home-git-write.service';
import { RemoteHostClient } from './remote-host.client';
import { findBatchChild, type DisconnectAllDetails } from './disconnect-all.operation';
import { isSharedVmGuardedKind, type SharedVmRetryConfirmation } from '../dtos/shared-vm.dto';
import type { GitOwnerStatus } from './git-owner.dto';
import { forceSyncStartRecoveryPending } from './file-sync-handoff';

const logger = createLogger('RemoteOperationsService');

const STUCK_HOME_WRITE_MS = 60_000;

@Injectable()
export class RemoteOperationsService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentStorage & ProjectStorage & RemoteStorage,
    private readonly runner: RemoteOperationRunner,
    private readonly remotes: RemotesService,
    private readonly vault: ProviderAuthVaultService,
    private readonly providers: ProviderAdapterFactory,
    private readonly installHostOperation: InstallHostOperation,
    private readonly sshKeys: SshKeyService,
    @Inject(REMOTE_HEALTH_PORT) private readonly health: RemoteHealthPort,
    private readonly choices: ConnectChoicesStore,
    private readonly files: RemoteFileSyncService,
    private readonly gitOwners: GitOwnerStore,
    private readonly host: RemoteHostClient,
    private readonly homeWrites: HomeGitWriteService,
  ) {}

  /** The VM record is the authority; this PC's cached owner and generation answer when it cannot be read. */
  async gitOwnerStatus(projectId: string): Promise<GitOwnerStatus> {
    await this.storage.getProject(projectId);
    const binding = await this.storage.getRemoteProjectBinding(projectId);
    if (binding?.state !== 'remote') {
      return {
        connected: false,
        remoteId: null,
        remoteName: null,
        owner: 'home',
        generation: 0,
        live: false,
        homeWrites: 0,
        vmHolds: 0,
        transition: null,
        checkpoint: null,
        warnings: [],
      };
    }
    const remote = await this.storage.getRemote(binding.remoteId);
    const warnings: string[] = [];
    const syncWarning = this.files.warning(projectId);
    if (syncWarning) warnings.push(syncWarning);
    const record = await this.host
      .gitCoordinatorStatus(binding.remoteId, projectId)
      .catch((error: unknown) => {
        logger.warn({ error, projectId }, 'VM Git record could not be read');
        warnings.push("The VM could not be reached. Showing this PC's last known Git owner.");
        return null;
      });
    if (record?.closed)
      warnings.push('A project operation is in progress. New Git writes are paused.');
    // Every reclaim can leave recovered refs; a forced reclaim also gives the time.
    const recovery = await this.homeWrites.recoveryWarning(projectId, binding.remoteId, {
      name: remote.name,
      forcedReclaim: record?.forcedReclaim,
    });
    if (recovery) warnings.push(recovery);
    const unconfirmed = record?.homeWrites ?? {};
    const stuck = this.stuckHomeWrites(projectId, unconfirmed);
    if (stuck) warnings.push(stuck);
    return {
      connected: true,
      remoteId: binding.remoteId,
      remoteName: remote.name,
      owner: record?.owner ?? this.gitOwners.get(projectId),
      generation: record?.generation ?? this.gitOwners.generation(projectId),
      live: record !== null,
      homeWrites: Object.keys(unconfirmed).length,
      vmHolds: Object.keys(record?.vmHolds ?? {}).length,
      transition: record?.transition
        ? { kind: record.transition.kind, phase: record.transition.phase }
        : null,
      checkpoint: record?.checkpoint ?? null,
      warnings,
    };
  }

  /** Home writes the VM has held unconfirmed past `STUCK_HOME_WRITE_MS`; the VM record carries the time. */
  private stuckHomeWrites(projectId: string, homeWrites: Record<string, number>): string | null {
    const oldest = Math.min(...Object.values(homeWrites));
    if (!Number.isFinite(oldest) || Date.now() - oldest <= STUCK_HOME_WRITE_MS) return null;
    const since = `Home Git writes have waited for the VM since ${new Date(oldest).toISOString()}`;
    const reason = this.homeWrites.lastError(projectId);
    return reason ? `${since}: ${reason}.` : `${since}.`;
  }

  /**
   * Claims an unclaimed VM. With `baseUrl` (the bootstrap's address) the
   * remote is created for DevChain's address on the VM: the same host with
   * the claimed port. The VM always receives this PC's OS user and home path,
   * so stored absolute paths stay valid on the VM.
   */
  async claim(input: ClaimRemoteData): Promise<RemoteOperation> {
    const port = input.port ?? getEnvConfig().PORT;
    const details = await this.claimDetails({
      bootstrapUrl: '',
      providerAuth: input.providerAuth,
      installDocker: input.installDocker,
      sshPublicKeys: input.sshPublicKeys,
      port,
    });
    let remote: Remote;
    let bootstrapUrl: string;
    if (input.remoteId) {
      remote = await this.storage.getRemote(input.remoteId);
      await this.assertNoOpenHostOperation(remote.id);
      const address = requireRemoteAddress(remote);
      if (portOf(address) !== port) {
        throw new ValidationError(
          `The remote's address uses port ${portOf(address)}, but DevChain on the VM would listen on ${port}.`,
          { reason: 'claim_port_mismatch' },
        );
      }
      bootstrapUrl = address;
    } else {
      // The bootstrap and DevChain on the VM serve one certificate, so the
      // bootstrap's approves both. Nothing is saved or sent on a mismatch.
      const origin = normalizeRemoteBaseUrl(input.baseUrl ?? '');
      if (!origin) throw new ValidationError(BASE_URL_MESSAGE, { reason: 'base_url_invalid' });
      const certificate = await this.remotes.approveCertificate(
        origin,
        input.certificateFingerprint ?? '',
      );
      const prepared = await this.prepareAddressRemote(origin, input.name, port, certificate);
      remote = prepared.remote;
      bootstrapUrl = prepared.bootstrapUrl;
      await this.assertNoOpenHostOperation(remote.id);
      if (remote.tlsCertificate !== certificate) {
        remote = await this.storage.updateRemoteTlsCertificate(remote.id, certificate);
      }
      details.tlsCertificate = certificate;
    }
    details.bootstrapUrl = bootstrapUrl;
    return this.runner.start({
      kind: 'claim',
      remoteId: remote.id,
      projectId: null,
      details: details as unknown as Record<string, unknown>,
    });
  }

  async installHost(input: InstallHostData): Promise<RemoteOperation> {
    // The claim would refuse this only after the full install; check it now
    // so a refusal costs no SSH connection and names the rule and the value.
    const identity = assertClaimableIdentity();
    const resolvedSsh = await this.sshKeys.resolve(input.ssh);
    const port = getEnvConfig().PORT;
    const source = new URL(input.address);
    source.protocol = 'https:';
    source.port = '3000';
    // Before the row: a refused login choice must leave no VM behind.
    const claim = await this.claimDetails({
      bootstrapUrl: source.origin,
      providerAuth: input.providerAuth,
      installDocker: input.installDocker,
      sshPublicKeys: input.sshPublicKeys,
      port,
    });
    const remote = await this.prepareInstallRemote(
      source,
      input.name ?? `${source.hostname} (${identity.user})`,
      port,
    );
    const operationId = randomUUID();
    const details: InstallHostDetails = {
      ...claim,
      address: stripIpv6Brackets(new URL(input.address).hostname),
      sshUser: input.ssh.user,
      sshAuthKind: resolvedSsh.credentials.privateKey ? 'key' : 'password',
      ...(resolvedSsh.keyName ? { sshKeyName: resolvedSsh.keyName } : {}),
      minDiskGib: input.minDiskGib,
      ...(input.name ? { name: input.name } : {}),
    };
    this.installHostOperation.seedCredentials(operationId, resolvedSsh.credentials);
    try {
      return await this.runner.start({
        id: operationId,
        kind: 'install_host',
        remoteId: remote.id,
        projectId: null,
        details: details as unknown as Record<string, unknown>,
      });
    } catch (error) {
      this.installHostOperation.forget(operationId);
      throw error;
    }
  }

  async claimDetails(input: {
    bootstrapUrl: string;
    providerAuth: ProviderAuthSelection;
    installDocker?: boolean;
    sshPublicKeys?: string[];
    port?: number;
  }): Promise<ClaimDetails> {
    // The VM identity is locked to this PC; refuse a user name the bootstrap
    // would reject before any connection is opened.
    const identity = assertClaimableIdentity();
    const providerAuth = await this.providerChoices(input.providerAuth);
    return {
      bootstrapUrl: input.bootstrapUrl,
      userName: identity.user,
      homePath: identity.homePath,
      // Only a real POSIX uid can be requested; null never leaves a field the
      // bootstrap would refuse.
      ...(identity.uid !== null ? { uid: identity.uid } : {}),
      ...(identity.gid !== null ? { gid: identity.gid } : {}),
      version: getAppVersion(),
      port: input.port ?? getEnvConfig().PORT,
      providerAuth,
      installDocker: input.installDocker,
      sshPublicKeys: input.sshPublicKeys,
    };
  }

  /** Installs this home's version on a claimed host VM. */
  async updateHost(remoteId: string, installDocker?: boolean): Promise<RemoteOperation> {
    await this.storage.getRemote(remoteId);
    await this.assertNoOpenHostOperation(remoteId);
    await assertNoOpenShareOperation(this.storage, remoteId);
    const health = await this.health.refresh(remoteId);
    const optedIn = (await this.lastInstallDockerChoice(remoteId)) === true;
    const { version, registryOrigin } = resolveHostUpdateTarget();
    const details: UpdateHostDetails = {
      version,
      versionChange: health.version !== version,
      installDocker: installDocker ?? optedIn,
      dockerChange:
        installDocker === true &&
        (!optedIn || !(health.docker?.installed && health.docker.userInGroup)),
      ...(registryOrigin ? { npmRegistry: registryOrigin } : {}),
    };
    return this.runner.start({
      kind: 'update_host',
      remoteId,
      projectId: null,
      details: details as unknown as Record<string, unknown>,
    });
  }

  async updateLogins(remoteId: string, input: UpdateLoginsData): Promise<RemoteOperation> {
    const remote = await this.storage.getRemote(remoteId);
    await this.assertNoOpenHostOperation(remoteId);
    await assertNoOpenShareOperation(this.storage, remoteId);
    const [previousOperation] = await this.storage.listRemoteOperations({
      remoteId,
      kinds: CLAIM_IDENTITY_KINDS,
      states: ['done'],
      limit: 1,
    });
    const previous = previousOperation?.details as unknown as UpdateLoginsDetails | undefined;
    if (!previous) throw new ConflictError('This VM has no completed login setup.');
    const families = await this.vault.familiesOfRemote(remoteId);
    const previousProviderAuth: Record<string, ClaimProviderState> = {};
    for (const [provider, state] of Object.entries(previous.providerAuth)) {
      previousProviderAuth[provider] = {
        choice: state.choice,
        entryId: state.entryId,
        entryIds: state.entryIds,
        checkedOut: families
          .filter((family) => family.provider === provider)
          .map((family) => family.entryId),
      };
    }
    const choices = await this.providerChoices(input.providerAuth);
    const providerAuth = { ...previousProviderAuth };
    for (const [provider, choice] of Object.entries(choices)) {
      providerAuth[provider] = {
        ...choice,
        checkedOut: previousProviderAuth[provider]?.checkedOut,
      };
    }
    const details: UpdateLoginsDetails = {
      bootstrapUrl: requireRemoteAddress(remote),
      userName: previous.userName,
      sshPublicKeys: previous.sshPublicKeys,
      homePath: previous.homePath,
      version: getAppVersion(),
      port: previous.port,
      claimed: true,
      force: input.force,
      previousProviderAuth,
      providerAuth,
      changedProviders: Object.keys(choices),
      reauth: Object.keys(choices),
      appliedManifest: previous.appliedManifest,
    };
    return this.runner.start({
      kind: 'update_logins',
      remoteId,
      projectId: null,
      details: details as unknown as Record<string, unknown>,
    });
  }

  async attach(
    remoteId: string,
    projectId: string,
    docker?: DockerSelection,
  ): Promise<RemoteOperation> {
    requireRemoteAddress(await this.storage.getRemote(remoteId));
    await this.assertNoOpenVmOperation(remoteId);
    await this.storage.getProject(projectId);
    const includeDocker = Boolean(docker?.items.length);
    const operation = await this.runner.start({
      kind: 'attach',
      remoteId,
      projectId,
      details: includeDocker ? { dockerSelection: docker } : {},
    });
    this.choices.recordAttach(projectId, remoteId, includeDocker);
    return operation;
  }

  async forceSync(
    remoteId: string,
    projectId: string,
    source: ForceSyncSource,
  ): Promise<RemoteOperation> {
    requireRemoteAddress(await this.storage.getRemote(remoteId));
    await this.assertNoOpenVmOperation(remoteId);
    await this.storage.getProject(projectId);
    const offer = await this.files.forceSyncOffer(projectId);
    if (!offer.offered)
      throw new ConflictError(offer.reason ?? 'Force sync is not available for this project.');
    const record = await this.host.gitCoordinatorRecord(remoteId, projectId);
    if (await this.homeWrites.hasPendingRecovery(projectId, remoteId, record))
      throw forceSyncStartRecoveryPending();
    return this.runner.start({
      kind: 'force_sync',
      remoteId,
      projectId,
      details: { source, forceSync: { source } },
    });
  }

  /** Shares a user folder with the VM at the same path; this PC's files win the first copy. */
  async shareFolder(remoteId: string, input: ShareFolderRequestInput): Promise<RemoteOperation> {
    requireRemoteAddress(await this.storage.getRemote(remoteId));
    await this.assertNoOpenHostOperation(remoteId);
    const details = shareFolderOperationDetails(input);
    await assertNoOpenShareOperation(this.storage, remoteId, details.shareId);
    return this.runner.start({
      kind: 'share_folder',
      remoteId,
      projectId: null,
      details: { ...details },
    });
  }

  /**
   * A detach takes over a failed operation of the project without rolling it
   * back: a failed attach that already handed the project to the remote (its
   * rollback would release the host copy with the host's work), or, when
   * forced, a failed detach or force sync whose host steps cannot run. Any other open
   * operation keeps the detach out (409 from storage).
   */
  async detach(
    remoteId: string,
    projectId: string,
    force: boolean,
    dockerCopyBack?: DockerCopyBackRequest,
  ): Promise<RemoteOperation> {
    await this.storage.getRemote(remoteId);
    await this.assertNoOpenVmOperation(remoteId);
    await this.storage.getProject(projectId);
    const superseded = await this.findOperationToSupersede(projectId, force);
    const needsGitReopen = superseded?.details.gitAdmissionClosed === true;
    const details: DetachDetails = {
      force,
      ...(dockerCopyBack && !force && { dockerCopyBack }),
      ...(needsGitReopen && { gitAdmissionClosed: true }),
      ...(superseded?.kind === 'detach' &&
        superseded.remoteId === remoteId &&
        superseded.details.tracksReleased === true && { tracksReleased: true }),
    };
    const detach = await this.runner.start({
      kind: 'detach',
      remoteId,
      projectId,
      details: details as Record<string, unknown>,
      ...(superseded && {
        supersedes: {
          id: superseded.id,
          details: needsGitReopen ? { gitAdmissionClosed: false } : {},
        },
      }),
    });
    if (superseded) {
      logger.info(
        { operationId: superseded.id, kind: superseded.kind, detachId: detach.id, projectId },
        'Failed operation taken over by a detach',
      );
    }
    return detach;
  }

  private async findOperationToSupersede(
    projectId: string,
    force: boolean,
  ): Promise<RemoteOperation | null> {
    const [open] = await this.storage.listRemoteOperations({
      projectId,
      states: ['running', 'failed'],
      limit: 1,
    });
    if (!open || open.state !== 'failed') return null;
    // A retry may be executing or may start before the takeover: decide on the
    // row as it is once no step runs, and write only if it is still failed.
    await this.runner.whenIdle(open.id);
    const current = await this.storage.getRemoteOperation(open.id);
    if (current.state === 'running') throw inProgress(current, 'Another operation is running.');
    if (current.state !== 'failed') return null;
    if (current.kind === 'attach' && !stepDone(current, 'bind_remote')) {
      throw inProgress(
        current,
        'The connect has not handed the project to the remote; cancel it instead.',
      );
    }
    if (current.kind === 'detach' && !force) {
      throw inProgress(current, 'A disconnect failed; retry it or force a new disconnect.');
    }
    if (current.kind === 'force_sync' && !force) {
      throw inProgress(current, 'Force sync failed; retry it, or force a disconnect.');
    }
    if (current.kind !== 'attach' && current.kind !== 'detach' && current.kind !== 'force_sync') {
      throw inProgress(current, 'Another operation is open for this project.');
    }
    return current;
  }

  async disconnectAll(remoteId: string, input: DisconnectAllData): Promise<RemoteOperation> {
    await this.storage.getRemote(remoteId);
    await this.assertNoOpenHostOperation(remoteId);
    const details: DisconnectAllDetails = {
      force: input.force,
      projects: input.projects.map((project) => ({
        projectId: project.projectId,
        operationId: randomUUID(),
        ...(!input.force &&
          project.dockerCopyBack && {
            dockerCopyBack: structuredClone(project.dockerCopyBack),
          }),
      })),
    };
    return this.runner.start({
      kind: 'disconnect_all',
      remoteId,
      projectId: null,
      details: details as unknown as Record<string, unknown>,
    });
  }

  private async assertChildNotOwned(operation: RemoteOperation): Promise<void> {
    const parentId = operation.details.parentOperationId;
    if (typeof parentId !== 'string') return;
    const parent = await this.storage.getRemoteOperation(parentId);
    if (parent.state === 'running' || parent.state === 'failed') {
      throw new ConflictError(
        'Use Retry or Cancel on Disconnect all while it owns this Disconnect.',
        {
          code: 'REMOTE_OPERATION_OWNED_BY_PARENT',
          operationId: operation.id,
          parentOperationId: parentId,
        },
      );
    }
  }

  async list(filter: {
    projectId?: string;
    state?: RemoteOperationState;
    limit?: number;
  }): Promise<Array<RemoteOperationView & { children?: RemoteOperationView[] }>> {
    const operations = await this.storage.listRemoteOperations({
      projectId: filter.projectId,
      states: filter.state ? [filter.state] : undefined,
      limit: filter.limit,
    });
    return Promise.all(
      operations.map(async (operation) => {
        if (operation.kind !== 'disconnect_all') return this.runner.view(operation);
        const batch = operation.details as unknown as DisconnectAllDetails;
        const children = await Promise.all(
          batch.projects.map(({ operationId }) => findBatchChild(this.storage, operationId)),
        );
        return {
          ...this.runner.view(operation),
          children: children
            .filter((child): child is RemoteOperation => child !== null)
            .map((child) => this.runner.view(child)),
        };
      }),
    );
  }

  async get(id: string): Promise<RemoteOperationView> {
    return this.runner.view(await this.storage.getRemoteOperation(id));
  }

  /**
   * Re-runs a failed operation. For a claim whose login check failed,
   * `providerAuth` may replace the choices of the providers that failed.
   */
  async retry(
    id: string,
    providerAuth?: ProviderAuthSelection,
    ssh?: InstallHostData['ssh'],
    vm?: SharedVmRetryConfirmation,
  ): Promise<RemoteOperation> {
    const operation = await this.storage.getRemoteOperation(id);
    await this.assertChildNotOwned(operation);
    const mismatch = claimIdentityMismatch(operation.kind, operation.details);
    if (mismatch) {
      throw new ValidationError(mismatch, {
        reason: 'claim_identity_mismatch',
        operationId: id,
      });
    }
    if (ssh) await this.replaceSshCredentials(operation, ssh);
    if (providerAuth && Object.keys(providerAuth).length > 0) {
      await this.replaceFailedChoices(id, providerAuth);
    }
    if (vm) this.assertConfirmationApplies(operation, vm);
    if (operation.state === 'failed' && vm) {
      const { details } = await this.storage.getRemoteOperation(id);
      await this.storage.updateRemoteOperation(id, {
        expectedState: 'failed',
        details: {
          ...details,
          ...(vm &&
            isSharedVmGuardedKind(operation.kind) && {
              force: details.force === true || vm.force === true,
              forceOccupied: vm.forceOccupied ?? details.forceOccupied,
              confirmedOccupancy: vm.confirmedOccupancy ?? details.confirmedOccupancy,
            }),
          ...(vm?.confirmedUnsavedLogins && {
            confirmedUnsavedLogins: [
              ...((details as Partial<FinalLoginPullDetails>).confirmedUnsavedLogins ?? []),
              ...vm.confirmedUnsavedLogins,
            ],
          }),
          ...(vm?.saveAsNewLogins && {
            saveAsNewLogins: [
              ...((details as Partial<FinalLoginPullDetails>).saveAsNewLogins ?? []),
              ...vm.saveAsNewLogins,
            ],
          }),
        },
      });
      if (vm?.forceOccupied || vm?.force)
        await this.host
          .sharedVmNotify(operation.remoteId, { action: 'forced' })
          .catch(() => undefined);
    }
    return this.runner.retry(id);
  }

  private assertConfirmationApplies(
    operation: RemoteOperation,
    {
      confirmedUnsavedLogins: _lost,
      saveAsNewLogins: _saved,
      ...vmChoices
    }: SharedVmRetryConfirmation,
  ): void {
    if (operation.state === 'failed') {
      if (isSharedVmGuardedKind(operation.kind)) return;
      if (operation.kind === 'update_logins' && Object.keys(vmChoices).length === 0) return;
    }
    throw new ValidationError(
      'VM confirmation applies only to a failed Reset or Destroy. A failed login change accepts only the logins to lose or to save as new logins.',
    );
  }

  private async replaceFailedChoices(id: string, selection: ProviderAuthSelection): Promise<void> {
    const operation = await this.storage.getRemoteOperation(id);
    const details = operation.details as unknown as ClaimDetails;
    const reauth = details.reauth ?? [];
    const unexpected = Object.keys(selection).filter((provider) => !reauth.includes(provider));
    if (
      !(CLAIM_IDENTITY_KINDS as readonly string[]).includes(operation.kind) ||
      operation.state !== 'failed' ||
      unexpected.length > 0
    ) {
      throw new ValidationError(
        'New login choices apply only to the providers whose check failed in a claim.',
        { reason: 'retry_choices_not_applicable', providers: unexpected },
      );
    }
    const choices = await this.providerChoices(selection);
    const providerAuth = { ...details.providerAuth };
    for (const [provider, choice] of Object.entries(choices)) {
      // The resolve step releases what the old choice checked out.
      providerAuth[provider] = { ...choice, checkedOut: providerAuth[provider]?.checkedOut };
    }
    await this.storage.updateRemoteOperation(id, {
      details: {
        ...operation.details,
        providerAuth,
        ...(operation.kind === 'update_logins' ? { choicesReplaced: true } : {}),
      },
      expectedState: 'failed',
    });
  }

  /**
   * The VM row for a setup at `origin`, an already normalized https origin;
   * created when missing. A new row gets `tlsCertificate`; an existing row
   * keeps its own until the caller replaces it.
   */
  private async prepareAddressRemote(
    origin: string,
    name: string | undefined,
    port: number,
    tlsCertificate: string,
  ): Promise<{ remote: Remote; bootstrapUrl: string }> {
    const url = new URL(origin);
    const bootstrapUrl = url.origin;
    url.port = String(port);
    const devchainUrl = url.origin;
    const existing = (await this.storage.listRemotes({ limit: 500 })).items.find(
      (item) => item.baseUrl === devchainUrl,
    );
    const remote =
      existing ??
      (await this.storage.createRemote({
        name: name ?? url.hostname,
        baseUrl: devchainUrl,
        kind: 'address',
        tlsCertificate,
      }));
    return { remote, bootstrapUrl };
  }

  /** The row of an SSH install: that of an earlier try with this name, else a new one. */
  private async prepareInstallRemote(source: URL, name: string, port: number): Promise<Remote> {
    const url = new URL(source.origin);
    url.port = String(port);
    const baseUrl = url.origin;
    const existing = (await this.storage.listRemotes({ limit: 500 })).items.find(
      (item) => indexedName(item.name) === indexedName(name),
    );
    if (!existing || !(await this.isUnfinishedInstall(existing, url.hostname))) {
      return this.storage.createRemote({ name, baseUrl, kind: 'address', tlsCertificate: null });
    }
    await this.assertNoOpenHostOperation(existing.id);
    // A cancelled join leaves the port of the instance that it reserved.
    return existing.baseUrl === baseUrl
      ? existing
      : this.storage.updateRemoteBaseUrl(existing.id, baseUrl);
  }

  /**
   * A row at `hostname` whose setup never finished. A finished setup or a saved key means a
   * DevChain that works, and a row without a setup can be a VM that the user added by hand: an
   * install must not move their address.
   */
  private async isUnfinishedInstall(remote: Remote, hostname: string): Promise<boolean> {
    if (remote.kind !== 'address' || !remote.baseUrl) return false;
    if (new URL(remote.baseUrl).hostname !== hostname) return false;
    const [setups, finished] = await Promise.all([
      this.storage.listRemoteOperations({
        remoteId: remote.id,
        kinds: ['claim', 'install_host'],
        limit: 1,
      }),
      this.storage.listRemoteOperations({
        remoteId: remote.id,
        kinds: CLAIM_IDENTITY_KINDS,
        states: ['done'],
        limit: 1,
      }),
    ]);
    if (setups.length === 0 || finished.length > 0) return false;
    // A key that cannot be read is still a key.
    return this.storage.readRemoteApiKey(remote.id).then(
      (key) => key === null,
      () => false,
    );
  }

  private async providerChoices(
    selection: ProviderAuthSelection,
  ): Promise<Record<string, ClaimProviderState>> {
    const choices: Record<string, ClaimProviderState> = {};
    for (const [provider, choice] of Object.entries(selection)) {
      if (!this.providers.isSupported(provider)) {
        throw new ValidationError(`Provider "${provider}" is not supported.`, {
          reason: 'provider_not_supported',
          supported: this.providers.getSupportedProviders(),
        });
      }
      if (choice === 'skip') {
        choices[provider] = { choice: 'skip' };
      } else if (choice === 'generate') {
        if (!PROVIDER_AUTH_LOGIN_ADAPTERS[provider]) {
          throw new ValidationError(`${provider} has no isolated login; choose a stored token.`, {
            reason: 'provider_auth_paste_only',
            provider,
          });
        }
        choices[provider] = { choice: 'generate' };
      } else {
        const entryId = choice.slice('reuse:'.length);
        const entry = await this.vault.get(entryId);
        if (entry.provider !== provider) {
          throw new ValidationError(`The login "${entry.label}" belongs to ${entry.provider}.`, {
            reason: 'provider_auth_provider_mismatch',
            provider,
          });
        }
        choices[provider] = { choice: 'reuse', entryId };
      }
    }
    return choices;
  }

  /** One host or VM lifecycle operation per remote at a time. */
  /** The Docker option that the last finished operation on this remote recorded, if any. */
  async lastInstallDockerChoice(remoteId: string): Promise<boolean | undefined> {
    const previous = await this.storage.listRemoteOperations({
      remoteId,
      kinds: ['claim', 'create_vm', 'install_host', 'reset_vm', 'update_host'],
      states: ['done'],
      limit: 200,
    });
    return previous.find((operation) => typeof operation.details.installDocker === 'boolean')
      ?.details.installDocker as boolean | undefined;
  }

  async assertNoOpenHostOperation(remoteId: string): Promise<void> {
    const open = (
      await this.storage.listRemoteOperations({
        states: ['running', 'failed'],
        remoteId,
        kinds: HOST_LIFECYCLE_KINDS,
        limit: 1,
      })
    ).find(
      (operation) =>
        operation.remoteId === remoteId &&
        (HOST_LIFECYCLE_KINDS as readonly string[]).includes(operation.kind),
    );
    if (open) {
      throw inProgress(open, 'A host lifecycle operation is already open for this remote.');
    }
  }

  private async assertNoOpenVmOperation(remoteId: string): Promise<void> {
    const open = (
      await this.storage.listRemoteOperations({
        states: ['running', 'failed'],
        remoteId,
        kinds: VM_LIFECYCLE_KINDS,
        limit: 1,
      })
    ).find(
      (operation) =>
        operation.remoteId === remoteId &&
        (VM_LIFECYCLE_KINDS as readonly string[]).includes(operation.kind),
    );
    if (open) throw inProgress(open, 'A VM lifecycle operation is open for this remote.');
  }

  /** `ssh` lets the rollback of a failed host installation reach the VM; no step runs. */
  async cancel(id: string, ssh?: InstallHostData['ssh']): Promise<RemoteOperation> {
    const operation = await this.storage.getRemoteOperation(id);
    await this.assertChildNotOwned(operation);
    if (ssh) {
      await this.replaceSshCredentials(operation, ssh, (current) =>
        this.installHostOperation.assertCancellable(current),
      );
    }
    return this.runner.cancel(id);
  }

  /** Changes nothing unless the failed installation is idle and `assertAllowed` accepts it. */
  private async replaceSshCredentials(
    operation: RemoteOperation,
    ssh: InstallHostData['ssh'],
    assertAllowed?: (current: RemoteOperation) => void,
  ): Promise<void> {
    if (operation.kind !== 'install_host' || operation.state !== 'failed') {
      throw new ValidationError('SSH credentials apply only to a failed host installation.', {
        reason: 'retry_ssh_not_applicable',
      });
    }
    const resolvedSsh = await this.sshKeys.resolve(ssh);
    const current = await this.storage.getRemoteOperation(operation.id);
    this.runner.assertIdle(operation.id);
    assertAllowed?.(current);
    const { sshKeyName: _keyName, cancelError: _cancelError, ...details } = current.details;
    await this.storage.updateRemoteOperation(operation.id, {
      expectedState: 'failed',
      details: {
        ...details,
        sshUser: ssh.user,
        sshAuthKind: resolvedSsh.credentials.privateKey ? 'key' : 'password',
        ...(resolvedSsh.keyName ? { sshKeyName: resolvedSsh.keyName } : {}),
      },
    });
    // A rollback may have started during the write; it keeps the credentials that it has.
    this.runner.assertIdle(operation.id);
    this.installHostOperation.seedCredentials(operation.id, resolvedSsh.credentials);
  }
}

/** The name as `remotes_name_ci_idx` compares it: SQLite's `lower` changes only ASCII letters. */
function indexedName(name: string): string {
  return name.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function portOf(baseUrl: string): number {
  const url = new URL(baseUrl);
  return url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
}

function stepDone(operation: RemoteOperation, stepId: string): boolean {
  return operation.steps.some((step) => step.id === stepId && step.state === 'done');
}

function inProgress(operation: RemoteOperation, message: string): ConflictError {
  return new ConflictError(message, {
    code: 'REMOTE_OPERATION_IN_PROGRESS',
    projectId: operation.projectId,
    operationId: operation.id,
    kind: operation.kind,
    state: operation.state,
  });
}
