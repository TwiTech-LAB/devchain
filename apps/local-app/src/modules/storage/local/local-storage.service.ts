import { GateEventStorageDelegate } from './delegates/gate-event.delegate';
import { WorkEventStorageDelegate } from './delegates/work-event.delegate';
import { SessionUsageStore } from '../sessions/session-usage.store';
import {
  operatorExecution,
  publishCommittedOperatorDirectory,
} from '../../../common/http/operator-request';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { DB_CONNECTION } from '../db/db.provider';
import type { StorageService } from '../interfaces/storage.interface';
import type { SnapshotPromptWriter } from '../interfaces/snapshot-prompt-writer.interface';
import type { CreateTag, Tag } from '../models/domain.models';
import { createLogger } from '../../../common/logging/logger';
import { createStorageDelegateContext } from './delegates/base-storage.delegate';
import { ProjectStorageDelegate } from './delegates/project.delegate';
import { ProjectWorkspaceStorageDelegate } from './delegates/project-workspace.delegate';
import { RemoteStorageDelegate } from './delegates/remote.delegate';
import { ProviderAuthStorageDelegate } from './delegates/provider-auth.delegate';
import { VaultKeySlotStorageDelegate } from './delegates/vault-key-slot.delegate';
import { VaultEntryStorageDelegate } from './delegates/vault-entry.delegate';
import { ProjectReplicaReadStorageDelegate } from './delegates/project-replica-read.delegate';
import { ProjectReplicaStorageDelegate } from './delegates/project-replica.delegate';
import { ProjectHostStorageDelegate } from './delegates/project-host.delegate';
import { StatusStorageDelegate } from './delegates/status.delegate';
import { EpicStorageDelegate } from './delegates/epic.delegate';
import { TagStorageDelegate } from './delegates/tag.delegate';
import { PromptStorageDelegate } from './delegates/prompt.delegate';
import { ProviderStorageDelegate } from './delegates/provider.delegate';
import { SkillSourceStorageDelegate } from './delegates/skill-source.delegate';
import { AgentProfileStorageDelegate } from './delegates/agent-profile.delegate';
import { ProfileProviderConfigStorageDelegate } from './delegates/profile-provider-config.delegate';
import { AgentStorageDelegate } from './delegates/agent.delegate';
import { RecordStorageDelegate } from './delegates/record.delegate';
import { WatcherStorageDelegate } from './delegates/watcher.delegate';
import { SubscriberStorageDelegate } from './delegates/subscriber.delegate';
import { GuestStorageDelegate } from './delegates/guest.delegate';
import { TrackStorageDelegate } from './delegates/track.delegate';
import { WorktreeStorageDelegate } from './delegates/worktree.delegate';
import { ReviewStorageDelegate } from './delegates/review.delegate';
import { ProviderModelStorageDelegate } from './delegates/provider-model.delegate';
import { ProviderEffortStorageDelegate } from './delegates/provider-effort.delegate';
import { ProviderPluginPolicyStorageDelegate } from './delegates/provider-plugin-policy.delegate';
import { ScheduledEpicStorageDelegate } from './delegates/scheduled-epic.delegate';
import { SessionStorageDelegate } from './delegates/session.delegate';
import { IntegrationStorageDelegate } from './delegates/integration.delegate';
import { ExternalManagedSubtaskStorageDelegate } from './delegates/external-managed-subtask.delegate';
import { ExternalEstimateLogStorageDelegate } from './delegates/external-estimate-log.delegate';
import { IntegrationCredentialCipher } from './integration-credential-cipher';
import { StoredSecretCodec } from './stored-secret-codec';
import { VaultStoreKey } from './vault-store-key';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  REMOTE_REGISTRATIONS_CHANGED_EVENT,
  OPERATOR_DIRECTORY_CHANGED_EVENT,
} from '../remote-registration-events';
import { CommittedEventStore } from '../../events/services/committed-event.store';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { WorkEventRecorder } from './work-event-recorder';
import {
  DurableEventRegistryService,
  type PreparedEvent,
} from '../../events/services/durable-event-registry.service';
import type { EventChangeDetail } from '../../events/services/event-project-change';
import { STORAGE_ROUTES } from './storage-routes';
import type { LocalStorageDelegates } from './storage-routes';
import { ProjectWriteGate } from '../write-gate/project-write-gate';
import { ProjectWriteLookup } from '../write-gate/storage-write-scope';
import type { StorageScopeResolver } from '../write-gate/storage-write-scope';

const logger = createLogger('LocalStorageService');

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- Members are bound from STORAGE_ROUTES, whose satisfies clause checks every signature.
export interface LocalStorageService extends StorageService, SnapshotPromptWriter {}

@Injectable()
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- Members are bound from STORAGE_ROUTES, whose satisfies clause checks every signature.
export class LocalStorageService {
  constructor(
    @Inject(DB_CONNECTION) db: BetterSQLite3Database,
    @Optional() integrationCredentialCipher?: IntegrationCredentialCipher,
    @Optional() committedEventStore?: CommittedEventStore,
    @Optional() gate?: ProjectWriteGate,
    @Optional() vaultStoreKey?: VaultStoreKey,
    @Optional() eventEmitter?: EventEmitter2,
    @Optional() usage?: SessionUsageStore,
    @Optional() journal: ProjectChangeJournal = new ProjectChangeJournal(),
  ) {
    const context = createStorageDelegateContext(db, gate, usage, journal);
    const eventStore =
      committedEventStore ??
      new CommittedEventStore(db, new DurableEventRegistryService(), journal);
    const recorder = new WorkEventRecorder(context);
    const appendEvent = (event: PreparedEvent, detail?: EventChangeDetail): void => {
      eventStore.appendInCurrentTransaction(event, detail);
      recorder.record(event);
    };
    const credentialCipher = integrationCredentialCipher ?? new IntegrationCredentialCipher();
    const storedSecrets = new StoredSecretCodec(
      credentialCipher,
      vaultStoreKey ?? new VaultStoreKey(),
    );
    const createTag = (data: CreateTag): Tag => delegates.tag.createTagSync(data);
    const notifyDirectory = (): undefined => {
      publishCommittedOperatorDirectory(() => eventEmitter?.emit(OPERATOR_DIRECTORY_CHANGED_EVENT));
    };
    const delegates: LocalStorageDelegates = {
      project: new ProjectStorageDelegate(context, notifyDirectory, (epicIds) =>
        delegates.epic.recordRelationsEndingWith(epicIds),
      ),
      projectWorkspace: new ProjectWorkspaceStorageDelegate(context, notifyDirectory),
      remote: new RemoteStorageDelegate(
        context,
        credentialCipher,
        storedSecrets,
        () => {
          eventEmitter?.emit(REMOTE_REGISTRATIONS_CHANGED_EVENT);
          return undefined;
        },
        notifyDirectory,
      ),
      providerAuth: new ProviderAuthStorageDelegate(context, storedSecrets),
      vaultKeySlot: new VaultKeySlotStorageDelegate(context),
      vaultEntry: new VaultEntryStorageDelegate(context),
      projectReplicaRead: new ProjectReplicaReadStorageDelegate(context),
      projectReplica: new ProjectReplicaStorageDelegate(context, {
        appendEvent,
      }),
      projectHost: new ProjectHostStorageDelegate(context),
      status: new StatusStorageDelegate(context),
      tag: new TagStorageDelegate(context),
      prompt: new PromptStorageDelegate(context, {
        createTag,
      }),
      epic: new EpicStorageDelegate(context, {
        createTag,
        getAgent: (id) => delegates.agent.getAgentSync(id),
        getAgentByName: (projectId, name, scope, options) =>
          delegates.agent.getAgentByName(projectId, name, scope, options),
        getStatus: (id) => delegates.status.getStatus(id),
        appendEvent,
      }),
      provider: new ProviderStorageDelegate(context, {
        updateProvider: (id, data) => delegates.provider.updateProvider(id, data),
      }),
      providerModel: new ProviderModelStorageDelegate(context),
      providerEffort: new ProviderEffortStorageDelegate(context),
      providerPluginPolicy: new ProviderPluginPolicyStorageDelegate(context),
      skillSource: new SkillSourceStorageDelegate(context),
      agentProfile: new AgentProfileStorageDelegate(context, {
        getAgentProfile: (id) => delegates.agentProfile.getAgentProfile(id),
        listAgentProfiles: (options) => delegates.agentProfile.listAgentProfiles(options),
      }),
      profileProviderConfig: new ProfileProviderConfigStorageDelegate(context),
      agent: new AgentStorageDelegate(context, {
        getAgentProfile: (id) => delegates.agentProfile.getAgentProfile(id),
      }),
      record: new RecordStorageDelegate(context, {
        createTag,
      }),
      watcher: new WatcherStorageDelegate(context),
      subscriber: new SubscriberStorageDelegate(context),
      guest: new GuestStorageDelegate(context),
      gateEvent: new GateEventStorageDelegate(context),
      workEvent: new WorkEventStorageDelegate(context),
      track: new TrackStorageDelegate(context),
      worktree: new WorktreeStorageDelegate(context),
      review: new ReviewStorageDelegate(context),
      scheduledEpic: new ScheduledEpicStorageDelegate(context),
      session: new SessionStorageDelegate(context),
      externalManagedSubtask: new ExternalManagedSubtaskStorageDelegate(context, appendEvent),
      externalEstimateLog: new ExternalEstimateLogStorageDelegate(context),
      integration: new IntegrationStorageDelegate(context, storedSecrets, {
        createEpicInTransaction: (data) => this.createEpicInTransaction(data),
        getEpicSync: (id) => delegates.epic.getEpicSync(id),
        updateEpicInTransaction: (...args) =>
          delegates.epic.updateEpicWithOptionalCascadeInTransaction(...args),
        appendEvent,
        handleConnectionMutation: (connectionId, provider, acknowledgeOrphanRisk) =>
          delegates.externalManagedSubtask.handleConnectionMutationSync(
            connectionId,
            provider,
            acknowledgeOrphanRisk,
          ),
      }),
    };

    const lookup = new ProjectWriteLookup(context.rawClient);
    for (const method of Object.keys(STORAGE_ROUTES) as Array<keyof typeof STORAGE_ROUTES>) {
      const route = STORAGE_ROUTES[method];
      const delegate: Partial<Record<keyof typeof STORAGE_ROUTES, unknown>> =
        delegates[route.delegate];
      const implementation = delegate[method];
      if (typeof implementation !== 'function') {
        throw new Error(`Storage route ${method} does not resolve to a function`);
      }
      const bound = implementation.bind(delegate) as (...args: unknown[]) => unknown;
      const scope = route.scope;
      const resolve =
        typeof scope === 'function' ? (scope as StorageScopeResolver<readonly unknown[]>) : null;
      const value =
        resolve && gate
          ? (...args: unknown[]): unknown => {
              if (!gate.hasBlockedProjects() && !operatorExecution()) return bound(...args);
              try {
                for (const projectId of resolve(args, lookup)) {
                  if (projectId !== null) gate.assertWritable(projectId);
                }
              } catch (error) {
                if ('synchronous' in route) throw error;
                return Promise.reject(error);
              }
              // An await here would lose the outer transaction's synchronous join window.
              return bound(...args);
            }
          : bound;
      Object.defineProperty(this, method, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
    logger.info('LocalStorageService initialized');
  }
}
