import { RemoteApiKeyService, remoteAuthorization } from '../auth/remote-api-key.service';
import { z } from 'zod';
import {
  HostIntegrationsStatusSchema,
  isOperatorRoutineAnswersCapability,
  HostVaultStatusSchema,
  ProviderCliRuntimeReportSchema,
} from '@devchain/shared';
import { ProviderCliVersionsService } from '../../providers/services/provider-cli-versions.service';
import { RemoteProviderCliSettingsService } from './remote-provider-cli-settings.service';
import { RemoteProviderUsageSettingsService } from './remote-provider-usage-settings.service';
import { RemoteOperatorPublicSettingsService } from './remote-operator-public-settings.service';
import { RemotePhoneListService } from './remote-phone-list.service';
import { RemoteProviderSettingsService } from './remote-provider-settings.service';
import { RemoteVaultPushService } from './remote-vault-push.service';
import {
  RemoteIntegrationPushService,
  type VmIntegrationsReport,
} from './remote-integration-push.service';
import {
  RemoteSkillSettingsService,
  type SkillSettingsPollCycle,
} from './remote-skill-settings.service';
import { DockerRuntimeSchema } from '../../core/controllers/docker-runtime';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { RemoteApiKeyUnreadableError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { getAppVersion } from '../../../common/app-version';
import { getEnvConfig } from '../../../common/config/env.config';
import { STORAGE_SERVICE, type RemoteStorage } from '../../storage/interfaces/storage.interface';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import { ProviderAuthWritebackService } from '../../provider-auth/provider-auth-writeback.service';
import type { HostStats } from '../../core/models/host-stats.model';
import type { Remote } from '../../storage/models/domain.models';
import { VmProvidersService } from '../../vm-providers/vm-providers.service';
import {
  HostEnvOverridesSchema,
  type HostEnvOverrideEntry,
} from '../host/host-env-override-report';
import type {
  RemoteHealthPort,
  RemoteHealthState,
  RemotePollListener,
} from '../ports/remote-health.port';
import { matchesHomePath } from '../home-identity';
import { isHostApiKeyRejection } from '../host-api-key';
import { remoteFetch, requireRemoteTls } from '../transport/remote-tls';
import { reportedVmUserMismatch, VmUidConflictSchema } from '../vm-user-identity';
import { RemoteSharedVmService } from './remote-shared-vm.service';
import { HomeSharedVmNoticesService } from './home-shared-vm-notices.service';

const logger = createLogger('RemoteHealthService');

// Notes: never let a hung remote block the poll interval.
const REQUEST_TIMEOUT_MS = 3000;
const OFFLINE_AFTER_CONSECUTIVE_FAILURES = 2;
// In-memory only; ~10 minutes of trend at the default poll interval.
const STATS_HISTORY_LIMIT = 60;

const API_KEY_REJECTED_ERROR = 'API key rejected';

/** A missing `integrations` field and one this build cannot read are different answers. */
function integrationsReport(value: unknown): VmIntegrationsReport {
  if (value === undefined) return { kind: 'absent' };
  const parsed = HostIntegrationsStatusSchema.safeParse(value);
  return parsed.success ? { kind: 'status', status: parsed.data } : { kind: 'unreadable' };
}

class HostApiKeyRejectedError extends Error {}

const OFFLINE_DEFAULT_STATE: RemoteHealthState = {
  online: false,
  apiKeyRejected: false,
  apiKeyUnreadable: false,
  version: null,
  versionMatches: false,
  homePath: null,
  uid: null,
  gid: null,
  stats: null,
  lastSeenAt: null,
  error: null,
  powerState: 'unknown',
};

interface RuntimeResponse {
  operatorRoutineAnswers?: unknown;
  cliVersions?: unknown;
  providerClis?: unknown;
  docker?: unknown;
  version?: unknown;
  homePath?: unknown;
  uid?: unknown;
  gid?: unknown;
  uidConflict?: unknown;
  providerEnvOverrides?: unknown;
  vault?: unknown;
  integrations?: unknown;
}

@Injectable()
export class RemoteHealthService implements RemoteHealthPort, OnModuleInit, OnModuleDestroy {
  private readonly state = new Map<string, RemoteHealthState>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly pollVersions = new Map<string, number>();
  private readonly statsHistory = new Map<string, HostStats[]>();
  /**
   * The refresh running for each remote. A newer poll would make its answer
   * stale, so the timer skips these remotes and refreshes run one at a time.
   */
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly listeners = new Set<RemotePollListener>();
  private unregisterCliCheck?: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: RemoteStorage,
    @Inject(REALTIME_BROADCASTER) private readonly broadcaster: RealtimeBroadcaster,
    private readonly familyWriteback: ProviderAuthWritebackService,
    private readonly vmProviders: VmProvidersService,
    private readonly skillSettings: RemoteSkillSettingsService,
    private readonly cliSettings: RemoteProviderCliSettingsService,
    private readonly usageSettings: RemoteProviderUsageSettingsService,
    private readonly providerSettings: RemoteProviderSettingsService,
    private readonly cliVersions: ProviderCliVersionsService,
    private readonly apiKeys: RemoteApiKeyService,
    private readonly sharedVm: RemoteSharedVmService,
    private readonly notices: HomeSharedVmNoticesService,
    private readonly vaultPush: RemoteVaultPushService,
    private readonly integrationPush: RemoteIntegrationPushService,
    private readonly operatorPublicSettings: RemoteOperatorPublicSettingsService,
    private readonly phoneList: RemotePhoneListService,
  ) {}

  onModuleInit(): void {
    this.vaultPush.useHealth((remoteId) => this.getState(remoteId));
    this.integrationPush.useHealth((remoteId) => this.getState(remoteId));
    this.operatorPublicSettings.useHealth((remoteId) => this.getState(remoteId));
    this.phoneList.useHealth((remoteId) => this.getState(remoteId));
    this.unregisterCliCheck = this.cliVersions.registerRemoteCheck(async () => {
      const { items } = await this.storage.listRemotes({ limit: 500 });
      await Promise.all(
        items
          .filter((remote) => {
            const state = this.getState(remote.id);
            return state.online && state.versionMatches && !state.apiKeyRejected;
          })
          .map((remote) => this.cliSettings.checkNow(remote.id)),
      );
    });
    const intervalMs = getEnvConfig().REMOTES_HEALTH_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.pollAll();
    }, intervalMs);
    void this.pollAll();
  }

  onModuleDestroy(): void {
    this.unregisterCliCheck?.();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getState(remoteId: string): RemoteHealthState {
    const state = this.state.get(remoteId) ?? OFFLINE_DEFAULT_STATE;
    const roster = this.sharedVm.lastRoster(remoteId);
    return roster ? { ...state, sharedVmRoster: roster } : state;
  }

  registerPollListener(listener: RemotePollListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getStatsHistory(remoteId: string): HostStats[] {
    const samples = this.statsHistory.get(remoteId);
    return samples ? [...samples] : [];
  }

  rejectApiKey(remoteId: string): void {
    this.pollVersions.set(remoteId, (this.pollVersions.get(remoteId) ?? 0) + 1);
    this.consecutiveFailures.set(remoteId, 0);
    this.commit(remoteId, {
      ...this.getState(remoteId),
      apiKeyRejected: true,
      stats: null,
      error: API_KEY_REJECTED_ERROR,
    });
  }

  async refresh(remoteId: string): Promise<RemoteHealthState> {
    const previous = this.refreshing.get(remoteId);
    const run = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.refreshNow(remoteId));
    this.refreshing.set(remoteId, run);
    try {
      await run;
    } finally {
      if (this.refreshing.get(remoteId) === run) this.refreshing.delete(remoteId);
    }
    return this.getState(remoteId);
  }

  private async refreshNow(remoteId: string): Promise<void> {
    this.operatorPublicSettings.reconcile();
    const remote = await this.storage.getRemote(remoteId);
    if (!remote.baseUrl) {
      this.commit(remote.id, OFFLINE_DEFAULT_STATE);
      return;
    }
    // One answer is enough to decide, in either direction.
    this.consecutiveFailures.set(remoteId, OFFLINE_AFTER_CONSECUTIVE_FAILURES - 1);
    await this.pollOne(remote, this.skillSettings.createPollCycle());
  }

  private async pollAll(): Promise<void> {
    this.operatorPublicSettings.reconcile();
    let remotes: Remote[];
    try {
      const result = await this.storage.listRemotes({ limit: 500 });
      remotes = result.items;
    } catch (error) {
      logger.error({ error: String(error) }, 'Failed to list remotes for health poll');
      return;
    }

    this.pruneDeletedRemotes(new Set(remotes.map(({ id }) => id)));
    for (const remote of remotes) {
      if (!remote.baseUrl) this.commit(remote.id, OFFLINE_DEFAULT_STATE);
    }
    const skillCycle = this.skillSettings.createPollCycle();
    await Promise.all(
      remotes
        .filter((remote) => remote.baseUrl !== null && !this.refreshing.has(remote.id))
        .map((remote) => this.pollOne(remote, skillCycle)),
    );
  }

  /** Drops tracked state for remotes deleted since the last poll, so the maps stay bounded. */
  private pruneDeletedRemotes(currentIds: Set<string>): void {
    this.skillSettings.prune(currentIds);
    this.notices.prune(currentIds);
    for (const trackedId of this.state.keys()) {
      if (!currentIds.has(trackedId)) {
        this.state.delete(trackedId);
        this.consecutiveFailures.delete(trackedId);
        this.statsHistory.delete(trackedId);
        this.pollVersions.delete(trackedId);
        for (const listener of this.listeners) listener.lost(trackedId);
      }
    }
  }

  private async pollOne(remote: Remote, skillCycle: SkillSettingsPollCycle): Promise<void> {
    const { id: remoteId, baseUrl } = remote;
    if (!baseUrl) return;
    const pollVersion = (this.pollVersions.get(remoteId) ?? 0) + 1;
    this.pollVersions.set(remoteId, pollVersion);
    try {
      const { certificate } = requireRemoteTls(remote);
      const key = await this.apiKeys.get(remoteId);
      const headers = remoteAuthorization(key);
      const [runtime, answeredStats] = await Promise.all([
        this.fetchJson<RuntimeResponse>(`${baseUrl}/api/runtime`, headers, certificate),
        this.fetchJson<HostStats>(`${baseUrl}/api/host/stats`, headers, certificate).catch(
          (error: unknown) => {
            if (error instanceof HostApiKeyRejectedError) return null;
            throw error;
          },
        ),
      ]);
      if (this.pollVersions.get(remoteId) !== pollVersion) return;
      // Before the commit: a rejected state tells every listener that the VM is lost.
      const stats =
        answeredStats ?? (await this.statsWithNewKey(remoteId, key, baseUrl, certificate));
      if (this.pollVersions.get(remoteId) !== pollVersion) return;
      this.consecutiveFailures.set(remoteId, 0);

      const version = typeof runtime.version === 'string' ? runtime.version : null;
      const homePath = typeof runtime.homePath === 'string' ? runtime.homePath : null;
      const uid = typeof runtime.uid === 'number' ? runtime.uid : null;
      const gid = typeof runtime.gid === 'number' ? runtime.gid : null;
      const uidConflict = VmUidConflictSchema.safeParse(runtime.uidConflict).data ?? null;
      const overrides = HostEnvOverridesSchema.safeParse(runtime.providerEnvOverrides);
      const providerEnvOverrides: HostEnvOverrideEntry[] | null = overrides.success
        ? overrides.data
        : null;
      const versionMatches = version !== null && version === getAppVersion();
      // A null stats response means the host refused this PC's API key.
      const apiKeyRejected = stats === null;
      const integrations = integrationsReport(runtime.integrations);
      // Before the commit: a link write that sees the VM online also sees what it reported.
      this.integrationPush.noteReport(remoteId, integrations);
      this.commit(remoteId, {
        online: true,
        apiKeyRejected,
        apiKeyUnreadable: false,
        sharedVmRoster: this.sharedVm.lastRoster(remoteId) ?? undefined,
        version,
        versionMatches,
        ...(isOperatorRoutineAnswersCapability(runtime.operatorRoutineAnswers) && {
          operatorRoutineAnswers: true,
        }),
        homePath,
        uid,
        gid,
        uidConflict,
        providerEnvOverrides,
        cliVersions: z.record(z.string()).safeParse(runtime.cliVersions).data ?? null,
        providerClis: ProviderCliRuntimeReportSchema.safeParse(runtime.providerClis).data ?? null,
        docker: DockerRuntimeSchema.safeParse(runtime.docker).data,
        stats,
        lastSeenAt: new Date().toISOString(),
        error: apiKeyRejected ? API_KEY_REJECTED_ERROR : null,
        powerState: 'running',
      });
      if (apiKeyRejected) return;
      this.appendStatsSample(remoteId, stats);

      if (remote.kind === 'proxmox') {
        try {
          const context = await this.sharedVm.context(remoteId);
          if (this.pollVersions.get(remoteId) !== pollVersion) return;
          this.commit(remoteId, {
            ...this.getState(remoteId),
            sharedVmRoster: context.lastRoster ?? undefined,
          });
        } catch (error) {
          logger.debug({ remoteId, error: String(error) }, 'Shared VM roster polling failed');
        }
      }
      await this.notices.poll(remoteId);
      if (this.pollVersions.get(remoteId) !== pollVersion) return;

      // The families pull rides a successful poll only; its own failures are
      // tolerated inside and never change the online/version state above.
      await this.familyWriteback.pullIfChanged(remoteId, baseUrl, certificate);
      if (versionMatches) {
        for (const listener of this.listeners) listener.polled(remoteId);
        void this.skillSettings.pushIfChanged(remoteId, skillCycle);
        void this.cliSettings.pushIfChanged(remoteId);
        void this.usageSettings.pushIfChanged(remoteId);
        void this.operatorPublicSettings.pushIfChanged(remoteId);
        void this.providerSettings.pushIfChanged(remoteId);
        void this.vaultPush.pushIfChanged(
          remoteId,
          HostVaultStatusSchema.safeParse(runtime.vault).data,
        );
      }
      // Revocations must reach a VM cache also while the versions differ.
      void this.integrationPush.pushIfChanged(
        remoteId,
        integrations.kind === 'status' ? integrations.status : undefined,
      );
      // The same for an un-pair by the user.
      void this.phoneList.exchange(remoteId);
    } catch (error) {
      if (this.pollVersions.get(remoteId) !== pollVersion) return;
      const failures = (this.consecutiveFailures.get(remoteId) ?? 0) + 1;
      this.consecutiveFailures.set(remoteId, failures);
      // Decided on this computer, so a second try cannot answer something else.
      const apiKeyUnreadable = error instanceof RemoteApiKeyUnreadableError;
      if (failures < OFFLINE_AFTER_CONSECUTIVE_FAILURES && !apiKeyUnreadable) {
        // Stay in the current state until the offline threshold is reached.
        return;
      }

      let powerState: RemoteHealthState['powerState'] = 'unknown';
      if (remote.kind === 'proxmox' && remote.vmIdentity) {
        try {
          powerState = await (
            await this.vmProviders.forRemote(remote)
          ).getPowerState(remote.vmIdentity);
        } catch {
          powerState = 'unknown';
        }
        // A refresh can bring the VM online while the power state loads.
        if (this.pollVersions.get(remoteId) !== pollVersion) return;
      }
      const previous = this.state.get(remoteId) ?? OFFLINE_DEFAULT_STATE;
      this.commit(remoteId, {
        ...previous,
        online: false,
        apiKeyRejected: apiKeyUnreadable ? false : previous.apiKeyRejected,
        apiKeyUnreadable,
        error: error instanceof Error ? error.message : String(error),
        powerState,
      });
    }
  }

  /**
   * The stats of a VM that refused `refused`, read with the key of an unconfirmed reset, or with
   * the current key when it changed during the poll. The VM's acceptance makes the pending key the
   * current one. Null, and never an error, when the VM stays closed to this PC.
   */
  private async statsWithNewKey(
    remoteId: string,
    refused: string | null,
    baseUrl: string,
    certificate: string,
  ): Promise<HostStats | null> {
    try {
      const statsWith = (key: string) =>
        this.fetchJson<HostStats>(
          `${baseUrl}/api/host/stats`,
          remoteAuthorization(key),
          certificate,
        );
      const current = await this.apiKeys.get(remoteId);
      if (current !== null && current !== refused) return await statsWith(current);
      const pending = await this.apiKeys.pendingToTry(remoteId);
      if (pending === null) return null;
      let stats: HostStats;
      try {
        stats = await statsWith(pending);
      } catch (error) {
        if (error instanceof HostApiKeyRejectedError) this.apiKeys.notePendingRefused(remoteId);
        throw error;
      }
      // Enter API key can have replaced both keys during the request.
      if ((await this.apiKeys.getPending(remoteId)) === pending) {
        await this.apiKeys.save(remoteId, pending);
        logger.info({ remoteId }, 'The VM accepted the API key of an unconfirmed reset');
      }
      return stats;
    } catch (error) {
      logger.debug({ remoteId, error: String(error) }, 'The VM did not accept a newer API key');
      return null;
    }
  }

  private appendStatsSample(remoteId: string, stats: HostStats): void {
    const samples = this.statsHistory.get(remoteId) ?? [];
    samples.push(stats);
    if (samples.length > STATS_HISTORY_LIMIT) {
      samples.splice(0, samples.length - STATS_HISTORY_LIMIT);
    }
    this.statsHistory.set(remoteId, samples);
  }

  private commit(remoteId: string, nextState: RemoteHealthState): void {
    const previous = this.state.get(remoteId);
    // lastSeenAt refreshes on every successful poll and would otherwise force an emit
    // even when nothing meaningful changed; it is stored but excluded from the gate.
    const changed = !previous || !this.isEquivalentIgnoringLastSeenAt(previous, nextState);
    this.state.set(remoteId, nextState);
    if (!nextState.online || !nextState.versionMatches || nextState.apiKeyRejected) {
      for (const listener of this.listeners) listener.lost(remoteId);
    }
    if (changed) {
      this.broadcaster.broadcastEvent('remotes', 'state', {
        remoteId,
        ...nextState,
        homePathMatches: matchesHomePath(nextState.homePath),
        dockerUserMismatch: reportedVmUserMismatch(nextState),
      });
    }
  }

  private isEquivalentIgnoringLastSeenAt(a: RemoteHealthState, b: RemoteHealthState): boolean {
    return (
      JSON.stringify(a.sharedVmRoster?.roster) === JSON.stringify(b.sharedVmRoster?.roster) &&
      a.sharedVmRoster?.ownUser === b.sharedVmRoster?.ownUser &&
      a.sharedVmRoster?.vmIdentity === b.sharedVmRoster?.vmIdentity &&
      JSON.stringify(a.cliVersions ?? null) === JSON.stringify(b.cliVersions ?? null) &&
      JSON.stringify(a.providerClis ?? null) === JSON.stringify(b.providerClis ?? null) &&
      JSON.stringify(a.docker) === JSON.stringify(b.docker) &&
      a.online === b.online &&
      a.apiKeyRejected === b.apiKeyRejected &&
      a.apiKeyUnreadable === b.apiKeyUnreadable &&
      a.version === b.version &&
      a.versionMatches === b.versionMatches &&
      a.operatorRoutineAnswers === b.operatorRoutineAnswers &&
      a.homePath === b.homePath &&
      a.uid === b.uid &&
      a.gid === b.gid &&
      JSON.stringify(a.uidConflict ?? null) === JSON.stringify(b.uidConflict ?? null) &&
      a.error === b.error &&
      a.powerState === b.powerState &&
      JSON.stringify(a.providerEnvOverrides ?? null) ===
        JSON.stringify(b.providerEnvOverrides ?? null) &&
      JSON.stringify(a.stats) === JSON.stringify(b.stats)
    );
  }

  private async fetchJson<T>(
    url: string,
    headers: Record<string, string>,
    certificate: string,
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await remoteFetch(url, { signal: controller.signal, headers }, certificate);
      if (await isHostApiKeyRejection(response)) {
        throw new HostApiKeyRejectedError(API_KEY_REJECTED_ERROR);
      }
      if (!response.ok) {
        throw new Error(`Unexpected status ${response.status} from ${url}`);
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timeout);
    }
  }
}
