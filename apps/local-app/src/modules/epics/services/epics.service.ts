import { trackScopeFor } from '../../storage/models/track-scope';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  STORAGE_SERVICE,
  type StorageService,
  type CreateEpicForProjectInput,
  type ListOptions,
  type EpicListOptions,
  type RemediationSource,
  type ListResult,
  type EpicAgentCascadeUpdateResult,
  type EpicGroupTransfer,
  type EpicExternalTaskChange,
  type EpicExternalTaskOutcome,
  type AgentStorage,
  type EpicStorage,
  type SubEpicStatusCounts,
  type GuestStorage,
  type ProjectStorage,
  type StatusStorage,
} from '../../storage/interfaces/storage.interface';
import type {
  Epic,
  EpicComment,
  ExternalTaskLink,
  ExternalTaskLinkInput,
  ExternalTaskLinkWriteOptions,
  UpdateEpic,
  CreateEpic,
  CreateEpicWithExternalTaskLink,
  CreateEpicWithExternalTaskLinkResult,
  CreateExternalTaskLink,
  IntegrationProvider,
  EpicRelationType,
  Project,
  Status,
} from '../../storage/models/domain.models';
import { EventsService } from '../../events/services/events.service';
import {
  AppError,
  ConflictError,
  NotFoundError,
  OptimisticLockError,
  StorageError,
  ValidationError,
  IndexedRelationError,
  RelationConfirmationRequiredError,
  RelationRouteConflictError,
  type RelationRouteEffectFacts,
} from '../../../common/errors/error-types';
import { SettingsService } from '../../settings/services/settings.service';
import { normalizeExternalTaskSourceUrl } from '../../external-integrations/models/external-task-source';
import type { ExternalTaskSourceSummary } from '../../external-integrations/models/external-provider.models';
import type { EventPayload } from '../../events/catalog';
import { epicUpdatedEvent } from '../../events/catalog/epic.updated';
import type { PreparedEvent } from '../../events/services/durable-event-registry.service';
import { ManagedProjectionLock } from '../../external-integrations/subscribers/managed-projection-lock';
import { isOrdinaryExternalTaskLink } from '../../storage/models/domain.models';
import { externalImportIdempotencyKey } from '../../storage/local/helpers/external-import-key';
import { resolveEpicRelationTargetSync } from './epic-relation-target-resolver';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import {
  isDefinitiveLinkWriteRefusal,
  RemoteHostClient,
} from '../../remotes/operations/remote-host.client';
import { RemoteLinkWriterService } from '../../remotes/services/remote-link-writer.service';
import { IntegrationVmCacheService } from '../../external-integrations/vm-cache/integration-vm-cache.service';
import {
  REMOTE_MIRROR_SYNC_PORT,
  type RemoteMirrorSyncPort,
} from '../../remotes/ports/remote-mirror-sync.port';
import {
  applyEpicDescriptionEdits,
  type EpicDescriptionEdit,
  type EpicDescriptionEditOutcome,
} from '../utils/apply-description-edits';
import { wrapLongProseLines } from '../utils/wrap-long-prose-lines';
interface EpicBroadcastPayload {
  projectId: string;
  type: 'created' | 'updated' | 'deleted' | 'comment.created';
  data: unknown;
}

type EpicHintName = 'epic.relations.invalidated' | 'epic.time.scope.invalidated';
type EpicHint = {
  [Name in EpicHintName]: { name: Name; payload: EventPayload<Name> };
}[EpicHintName];

type EpicUpdatedChanges = PreparedEvent<'epic.updated'>['payload']['changes'];

const epicUpdatedStoredFields = epicUpdatedEvent.schema.pick({
  epicId: true,
  projectId: true,
  parentId: true,
  version: true,
  epicTitle: true,
  projectName: true,
});

interface EpicUpdatedChangeNames {
  statusId?: { previousName?: string; currentName?: string };
  agentId?: { previousName?: string; currentName?: string };
  parentId?: { previousTitle?: string; currentTitle?: string };
}

interface EpicCreatedNames {
  projectName?: string;
  statusName?: string;
  agentName?: string;
  parentTitle?: string;
  parentAgentId?: string;
  parentAgentName?: string;
  creatorName?: string;
}

interface EpicCreatedLookup {
  id?: string;
  statusId?: string;
  agentId?: string | null;
  parentId?: string | null;
  createdBy?: string | null;
}

export type EpicRead = Epic & {
  remediates?: RemediationSource;
};

export interface EpicOperationContext {
  /** Actor who triggered this operation (agent or guest), null if unknown/system */
  actor?: { type: 'agent' | 'guest'; id: string } | null;
  sessionId?: string;
  /** Trusted agent-name snapshot captured at the operation boundary. */
  creatorAgentName?: string;
  /** Main is null. An omitted track leaves REST operations unscoped. */
  trackId?: string | null;
}

export interface UpdateEpicOutcome {
  statusChanged: boolean;
  agentUnchanged: boolean;
  previousAssigneeAgent: { id: string; name: string } | null;
  /**
   * Present when descriptionEdits or appendDescription ran; carries the final
   * text plus context snippets for the response, so callers need no re-read.
   */
  descriptionEdit?: EpicDescriptionEditOutcome;
  /** Present when the update set or cleared the epic's ordinary external task link. */
  externalTask?: EpicExternalTaskOutcome;
}

export type { EpicExternalTaskOutcome } from '../../storage/interfaces/storage.interface';

/**
 * Service-level update input: scalar UpdateEpic fields plus patch-style
 * description changes the service resolves against the epic it reads under
 * the caller's expected version.
 */
export interface UpdateEpicOperationInput extends UpdateEpic {
  descriptionEdits?: EpicDescriptionEdit[];
  appendDescription?: string;
  externalTask?: EpicExternalTaskChange;
}

export interface ImportExternalTaskInput {
  projectId: string;
  statusId: string;
  title: string;
  description: string | null;
  remote: {
    provider: IntegrationProvider;
    scopeKey: string;
    taskId: string;
    remoteKey: string;
    title: string;
    description: string | null;
    webUrl: string;
    workAreaId: string;
    workAreaName: string;
    statusName: string;
  };
}

export { externalImportIdempotencyKey };

/** One relation attachment for atomic Epic creation. */
export interface EpicRelationInputOperation {
  relatedEpicId: string;
  relation: EpicRelationType;
}

export interface CreateEpicForProjectOperationInput extends CreateEpicForProjectInput {
  relation?: EpicRelationInputOperation;
  relations?: EpicRelationInputOperation[];
  /** Written in the epic's own create transaction; see `setEpicExternalTaskLinkInTransaction`. */
  externalTaskLink?: ExternalTaskLinkInput;
}

/** `details.code` of each refused remediation source. MCP returns it as the error code. */
export const REMEDIATION_SOURCE_ERROR_CODES = {
  notDelivery: 'REMEDIATION_SOURCE_NOT_DELIVERY',
  originalUnavailable: 'REMEDIATION_SOURCE_UNAVAILABLE',
} as const;

/**
 * A refusal tied to one relation entry. The index sits in the details, so REST and
 * MCP both return it with the specific code.
 */
function sourceRefusal(
  message: string,
  relationIndex: number,
  details: Record<string, unknown> = {},
): ValidationError {
  return new ValidationError(message, { ...details, relationIndex });
}

@Injectable()
export class EpicsService {
  private readonly logger = new Logger(EpicsService.name);
  /** Tail of the in-flight host import per project and idempotency key. */
  private readonly hostImports = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: AgentStorage &
      EpicStorage &
      GuestStorage &
      ProjectStorage &
      StatusStorage &
      Pick<
        StorageService,
        | 'createEpicWithExternalTaskLink'
        | 'createEpicInTransaction'
        | 'getStatusSync'
        | 'createRemoteProjectExternalTaskLinkInTransaction'
        | 'setEpicExternalTaskLinkInTransaction'
        | 'setEpicRelationInTransaction'
        | 'getEpicSync'
        | 'getWorkspaceEpicsByIdPrefixSync'
        | 'updateLinkedEpic'
        | 'listProjectionIdsReleasedByEpicLinkChange'
        | 'findExternalTaskLinkSync'
        | 'getIntegrationConnection'
        | 'listExternalTaskLinksForEpic'
        | 'listExternalTaskLinksForEpics'
        | 'beginExternalLinkRelease'
        | 'closeExternalLinkReleaseAttempt'
      >,
    private readonly eventsService: EventsService,
    private readonly settingsService: SettingsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly gate: ProjectWriteGate,
    private readonly hostClient: RemoteHostClient,
    @Inject(REMOTE_MIRROR_SYNC_PORT) private readonly mirrorSync: RemoteMirrorSyncPort,
    private readonly projectionLock: ManagedProjectionLock,
    @Inject(IntegrationVmCacheService)
    private readonly host: Pick<IntegrationVmCacheService, 'isClaimedHost'>,
    @Inject(RemoteLinkWriterService)
    private readonly linkWriter: Pick<RemoteLinkWriterService, 'write'>,
  ) {}

  async createEpic(data: CreateEpic, context?: EpicOperationContext): Promise<Epic> {
    // Admit before emitting epic name-enrichment warnings.
    this.gate.assertWritable(data.projectId);
    // Clear agentId if creating in an auto-clean status
    this.applyAutoCleanIfNeeded(data.projectId, data.statusId, data);
    const createData = { ...data, createdBy: this.deriveCreatedBy(context) };
    const project = await this.resolveEpicWriteProject(data.projectId);
    const names = await this.resolveEpicCreatedNames(createData, context?.actor, {
      projectName: project?.name,
    });

    let prepared: PreparedEvent<'epic.created'> | null = null;
    const epic = await this.storage.createEpic(
      createData,
      (created) => (prepared = this.prepareEpicCreatedEvent(created, context, names)),
    );

    this.afterEpicCommit({ events: this.preparedCreatedEvents(epic.id, prepared) });

    return epic;
  }

  async createEpicWithExternalTaskLink(
    data: CreateEpicWithExternalTaskLink,
    context?: EpicOperationContext,
  ): Promise<CreateEpicWithExternalTaskLinkResult> {
    // Admit before emitting epic name-enrichment warnings.
    this.gate.assertWritable(data.epic.projectId);
    const epic = { ...data.epic };
    this.applyAutoCleanIfNeeded(epic.projectId, epic.statusId, epic);
    const createData = { ...epic, createdBy: this.deriveCreatedBy(context) };
    const project = await this.resolveEpicWriteProject(epic.projectId);
    const names = await this.resolveEpicCreatedNames(createData, context?.actor, {
      projectName: project?.name,
    });

    let prepared: PreparedEvent<'epic.created'> | null = null;
    const result = await this.storage.createEpicWithExternalTaskLink(
      {
        ...data,
        epic: createData,
      },
      (created) =>
        created.created
          ? (prepared = this.prepareEpicCreatedEvent(created.epic, context, names))
          : null,
    );
    this.afterEpicCommit({
      events: result.created ? this.preparedCreatedEvents(result.epic.id, prepared) : [],
      hints: this.linkScopeHints(project?.workspaceId),
    });
    return result;
  }

  /**
   * Imports a vendor task as an epic with its link row. For a project a remote
   * owns, the epic is created on the host and only the link row is written
   * here; see `importExternalTaskThroughHost`.
   */
  async importExternalTask(
    input: ImportExternalTaskInput,
    context?: EpicOperationContext,
  ): Promise<CreateEpicWithExternalTaskLinkResult> {
    const owner = this.gate.getRemoteOwner(input.projectId);
    // Only a settled binding goes through the host: while attaching the host
    // is not thawed yet, and while detaching it is frozen.
    const remoteId = owner?.state === 'remote' ? owner.remoteId : null;
    if (!remoteId) {
      // Admit before integration lookups and host import calls.
      this.gate.assertWritable(input.projectId);
    }
    const [project, status, connection] = await Promise.all([
      this.storage.getProject(input.projectId),
      this.storage.getStatus(input.statusId),
      this.storage.getIntegrationConnection({
        projectId: input.projectId,
        provider: input.remote.provider,
      }),
    ]);
    if (status.projectId !== project.id) {
      throw new ValidationError('Select a status from the chosen DevChain project.', {
        field: 'statusId',
      });
    }
    if (!connection) {
      throw new ValidationError('Connect the integration before importing this task.', {
        provider: input.remote.provider,
        reason: 'not_connected',
      });
    }

    const externalTaskLink: Omit<CreateExternalTaskLink, 'epicId'> = {
      connectionId: connection.id,
      provider: input.remote.provider,
      remoteScopeKey: input.remote.scopeKey,
      remoteTaskId: input.remote.taskId,
      sourceSnapshot: {
        remoteKey: input.remote.remoteKey,
        title: input.remote.title,
        description: input.remote.description,
        webUrl: input.remote.webUrl,
        workAreaId: input.remote.workAreaId,
        workAreaName: input.remote.workAreaName,
        statusName: input.remote.statusName,
      },
    };
    if (remoteId) {
      return this.importExternalTaskThroughHost(remoteId, project, status, input, {
        ...externalTaskLink,
        connectionGeneration: connection.generation,
      });
    }

    return this.createEpicWithExternalTaskLink(
      {
        epic: {
          projectId: project.id,
          statusId: status.id,
          title: input.title,
          description: input.description,
          parentId: null,
          agentId: null,
          data: null,
          skillsRequired: null,
          tags: [],
        },
        externalTaskLink,
      },
      context,
    );
  }

  /**
   * The host is the only writer of a remote-owned project's epics. A VM of this
   * version also owns the links: it creates the epic and link in one write, or
   * answers with the task's existing link. Otherwise home keeps the link row:
   * find or create the host epic by idempotency key, pull it into the mirror,
   * then write the link. A retry reuses the epic either path created by key.
   */
  private async importExternalTaskThroughHost(
    remoteId: string,
    project: Project,
    status: Status,
    input: ImportExternalTaskInput,
    {
      connectionGeneration,
      ...link
    }: Omit<CreateExternalTaskLink, 'epicId'> & {
      connectionGeneration: number;
    },
  ): Promise<CreateEpicWithExternalTaskLinkResult> {
    const idempotencyKey = externalImportIdempotencyKey(
      link.provider,
      link.remoteScopeKey,
      link.remoteTaskId,
    );
    const findLink = () =>
      this.storage.findExternalTaskLinkSync(
        project.id,
        link.provider,
        link.remoteScopeKey,
        link.remoteTaskId,
      );
    const existingImport = (existing: ExternalTaskLink) => ({
      epic: this.storage.getEpicSync(existing.epicId),
      externalTaskLink: existing,
      created: false,
    });

    // Home's link rows are current only here; for a VM that owns the links the mirror
    // can be stale, so `onHost` lets the VM decide whether the task is linked.
    const atHome = async (): Promise<CreateEpicWithExternalTaskLinkResult> => {
      const linked = findLink();
      if (linked) return existingImport(linked);
      const epicId =
        (await this.hostClient.findEpicByIdempotencyKey(remoteId, project.id, idempotencyKey)) ??
        (
          await this.hostClient.createEpic(remoteId, {
            projectId: project.id,
            statusId: status.id,
            title: input.title,
            description: input.description,
            data: { idempotencyKey },
          })
        ).id;

      await this.mirrorSync.pullNow(project.id);

      return this.storage.runInSyncTransaction(() => {
        const winner = findLink();
        if (winner) return existingImport(winner);
        const epic = this.getMirroredEpic(epicId, remoteId, project.id);
        const externalTaskLink = this.storage.createRemoteProjectExternalTaskLinkInTransaction({
          ...link,
          epicId,
        });
        return { epic, externalTaskLink, created: true };
      });
    };
    const onHost = async (): Promise<CreateEpicWithExternalTaskLinkResult> => {
      const answer = await this.hostClient.importExternalTask(remoteId, project.id, {
        idempotencyKey,
        epic: { statusId: status.id, title: input.title, description: input.description },
        link: {
          connectionId: link.connectionId ?? '',
          connectionGeneration,
          provider: link.provider,
          remoteScopeKey: link.remoteScopeKey,
          remoteTaskId: link.remoteTaskId,
          sourceSnapshot: link.sourceSnapshot,
        },
      });
      await this.mirrorSync.pullNow(project.id);
      const epic = this.getMirroredEpic(answer.epicId, remoteId, project.id);
      const mirrored = findLink();
      const externalTaskLink: ExternalTaskLink =
        mirrored?.id === answer.linkId
          ? mirrored
          : {
              ...link,
              id: answer.linkId,
              epicId: answer.epicId,
              projectId: project.id,
              createdAt: epic.updatedAt,
              updatedAt: epic.updatedAt,
            };
      return { epic, externalTaskLink, created: answer.created };
    };

    // Serialized per key: the host lookup and create are two requests, so two
    // concurrent imports of one task would otherwise both miss and both create.
    const result = await this.serializeHostImport(`${project.id}\n${idempotencyKey}`, () =>
      this.linkWriter.write(remoteId, project.id, { home: atHome, host: onHost }),
    );

    if (result.created) {
      this.afterEpicCommit({ hints: this.linkScopeHints(project.workspaceId) });
    }
    return result;
  }

  /** `pullNow` leaves the mirror as it is when the host is unreachable. */
  private getMirroredEpic(epicId: string, remoteId: string, projectId: string): Epic {
    try {
      return this.storage.getEpicSync(epicId);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      throw new ConflictError(
        'The epic was created on the remote but has not reached this computer yet; try again.',
        { code: 'REMOTE_MIRROR_PENDING', retryable: true, remoteId, projectId, epicId },
      );
    }
  }

  private async serializeHostImport<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.hostImports.get(key) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.catch(() => undefined);
    this.hostImports.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.hostImports.get(key) === tail) this.hostImports.delete(key);
    }
  }

  async listExternalTaskSources(epicId: string): Promise<ExternalTaskSourceSummary[]> {
    const links = await this.storage.listExternalTaskLinksForEpic(epicId);
    return links.map((link) => this.projectExternalTaskSourceSummary(link));
  }

  async listExternalTaskSourcesBatch(
    epicIds: string[],
  ): Promise<Array<{ epicId: string } & ExternalTaskSourceSummary>> {
    // Deduplicate before the bounded IN query; missing and unlinked IDs simply
    // produce no rows and are omitted from the response.
    const uniqueIds = [...new Set(epicIds)];
    if (uniqueIds.length === 0) return [];
    const links = await this.storage.listExternalTaskLinksForEpics(uniqueIds);
    return links.map((link) => ({
      epicId: link.epicId,
      ...this.projectExternalTaskSourceSummary(link),
    }));
  }

  /**
   * Unlinks exactly `linkId`. A link replaced or removed since the caller read
   * it fails with `EXTERNAL_TASK_LINK_STALE`, so a newer link is never removed.
   */
  async unlinkExternalTaskSource(epicId: string, linkId: string): Promise<void> {
    const epic = await this.storage.getEpic(epicId);
    const owner = this.gate.getRemoteOwner(epic.projectId);
    if (owner?.state === 'remote') {
      const { remoteId } = owner;
      const projectId = epic.projectId;
      const project = await this.resolveEpicWriteProject(projectId);
      // Home keeps the estimate ledger, so before each dispatch, a retry after a reseed
      // too, it checks the tasks this unlink removes (the parent's and its managed
      // subtasks') for pending estimates and records the dispatch as an attempt. Until
      // home's copy drops the link, an attempt the VM has not refused keeps those tasks
      // from new estimates: the next pull may remove the link resolving one needs.
      await this.linkWriter.write(remoteId, projectId, {
        home: () => {
          throw new ConflictError('Update the VM to unlink tasks in this project.', {
            code: 'REMOTE_UPDATE_REQUIRED',
            remoteId,
            projectId,
          });
        },
        host: async () => {
          const attempt = await this.storage.beginExternalLinkRelease(epicId, linkId);
          try {
            await this.hostClient.unlinkExternalTask(remoteId, projectId, epicId, linkId);
          } catch (error) {
            if (attempt && isDefinitiveLinkWriteRefusal(error)) {
              await this.storage.closeExternalLinkReleaseAttempt(linkId, attempt);
            }
            throw error;
          }
        },
      });
      await this.mirrorSync.pullNow(projectId);
      await this.storage.closeExternalLinkReleaseAttempt(linkId, null);
      // The release is confirmed only once home's copy dropped the link: the apply that
      // drops it also releases its managed subtasks, after any vendor call on them ends.
      // A pull that failed or did not run leaves the link, and the next pull drops it.
      const links = await this.storage.listExternalTaskLinksForEpic(epicId);
      if (links.some((link) => link.id === linkId)) {
        throw new ConflictError(
          'The VM removed the link, but home has not caught up yet; it updates after the next sync.',
          { code: 'REMOTE_UNLINK_PENDING', retryable: false, remoteId, projectId, epicId, linkId },
        );
      }
      this.afterEpicCommit({ hints: this.linkScopeHints(project?.workspaceId) });
      return;
    }
    await this.updateEpicWithOutcome(
      epicId,
      { externalTask: { clear: true, linkId } },
      epic.version,
    );
  }

  private projectExternalTaskSourceSummary(link: ExternalTaskLink): ExternalTaskSourceSummary {
    const snapshot = link.sourceSnapshot;
    const bounded = (value: unknown, fallback: string, max: number): string =>
      typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
    return {
      id: link.id,
      managed: !isOrdinaryExternalTaskLink(link),
      provider: link.provider,
      remoteTaskId: link.remoteTaskId,
      remoteKey: bounded(snapshot.remoteKey, link.remoteTaskId, 256),
      title: bounded(snapshot.title, link.remoteTaskId, 1_000),
      workAreaName: bounded(snapshot.workAreaName, 'Unknown work area', 1_000),
      statusName: bounded(snapshot.statusName, 'Unknown', 256),
      webUrl: normalizeExternalTaskSourceUrl(link.provider, snapshot.webUrl),
      linkedAt: link.createdAt,
    };
  }

  async listEpics(params: {
    projectId?: string;
    statusId?: string;
    parentId?: string;
    type?: 'active' | 'archived' | 'all';
    options?: EpicListOptions;
  }): Promise<ListResult<EpicRead>> {
    const { projectId, statusId, parentId, type = 'active', options = {} } = params;
    if (parentId) return this.storage.listSubEpics(parentId, options);

    let page: ListResult<Epic>;
    if (statusId) {
      page = await this.storage.listEpicsByStatus(statusId, options);
    } else if (projectId) {
      page = await this.storage.listProjectEpics(projectId, { ...options, type });
    } else {
      throw new ValidationError('Provide projectId, statusId, or parentId to list epics.');
    }
    return { ...page, items: await this.withRemediations(page.items) };
  }

  async getEpicById(id: string): Promise<EpicRead> {
    const [epic] = await this.withRemediations([await this.storage.getEpic(id)]);
    return epic;
  }

  private async withRemediations(epics: Epic[]): Promise<EpicRead[]> {
    const ids = epics.filter((epic) => epic.kind === 'remediation').map((epic) => epic.id);
    if (!ids.length) return epics;
    const states = await this.storage.getRemediationStates(ids);
    return epics.map((epic) => {
      const state = states.get(epic.id);
      if (!state || !epic.remediatesEpicId) return epic;
      return {
        ...epic,
        remediates: { epicId: epic.remediatesEpicId, taskId: epic.remediatesTaskId, state },
      };
    });
  }

  async listSubEpics(parentId: string, options: ListOptions = {}): Promise<ListResult<Epic>> {
    return this.storage.listSubEpics(parentId, options);
  }

  async countSubEpicsByStatusBatch(
    projectId: string,
    parentIds: string[],
  ): Promise<SubEpicStatusCounts[]> {
    return this.storage.countSubEpicsByStatusBatch(projectId, parentIds);
  }

  async countSubEpicsByStatus(parentId: string): Promise<Record<string, number>> {
    return this.storage.countSubEpicsByStatus(parentId);
  }

  /**
   * Agent and guest text is wrapped so clients with a per-line read limit can read it
   * back; text without an actor (people, imports, schedules) is stored as given.
   */
  private wrapAgentText(
    text: string | null | undefined,
    context?: EpicOperationContext,
  ): string | null | undefined {
    return context?.actor && text ? wrapLongProseLines(text) : text;
  }

  async createEpicForProject(
    projectId: string,
    input: CreateEpicForProjectOperationInput,
    context?: EpicOperationContext,
    beforeInsert?: () => undefined,
  ): Promise<Epic> {
    // Admit before emitting status/name lookup warnings.
    this.gate.assertWritable(projectId);
    const { relation, relations, externalTaskLink, ...epicInput } = input;
    if (relation && relations) throw new ValidationError('Specify either relation or relations.');
    if (epicInput.kind && epicInput.parentId)
      throw new ValidationError('Only root epics may have a kind.');
    const relationList: EpicRelationInputOperation[] = relations ?? (relation ? [relation] : []);
    const statusSnapshot = await this.resolveEpicCreatedStatusSnapshot(
      projectId,
      epicInput.statusId,
    );
    // The effective status, explicit or default, decides the cleanup. A named
    // assignment is resolved after it and still assigns.
    this.applyAutoCleanIfNeeded(projectId, statusSnapshot.statusId, epicInput);
    let agentId = epicInput.agentId;
    let agentName: string | undefined;
    if (!agentId && epicInput.agentName?.trim()) {
      const trackId =
        epicInput.trackId === undefined && epicInput.parentId
          ? (await this.storage.getEpic(epicInput.parentId)).trackId
          : epicInput.trackId;
      const agent = await this.storage.getAgentByName(
        projectId,
        epicInput.agentName,
        trackScopeFor(trackId),
      );
      agentId = agent.id;
      agentName = agent.name;
    }
    const createInput = {
      ...epicInput,
      description: this.wrapAgentText(epicInput.description, context),
      statusId: statusSnapshot.statusId,
      agentId,
      createdBy: this.deriveCreatedBy(context),
    };
    const project = await this.resolveEpicWriteProject(projectId);
    const names = await this.resolveEpicCreatedNames(
      {
        statusId: createInput.statusId,
        agentId: createInput.agentId ?? null,
        parentId: createInput.parentId ?? null,
        createdBy: createInput.createdBy,
      },
      context?.actor,
      { projectName: project?.name, statusName: statusSnapshot.statusName, agentName },
    );

    let prepared: PreparedEvent<'epic.created'> | null = null;
    let preparedLink: PreparedEvent<'epic.external_link.changed'> | null = null;
    let relationWorkspaceId: string | null = null;
    let epic: Epic;
    if (
      createInput.kind === 'remediation' ||
      beforeInsert ||
      relationList.length > 0 ||
      externalTaskLink
    ) {
      epic = await this.storage.runInSyncTransaction(() => {
        // The check protects references resolved before the writer took the queue.
        beforeInsert?.();
        const statusId = createInput.statusId;
        if (!statusId) {
          throw new ValidationError('Project has no statuses configured.', { projectId });
        }
        const status = this.storage.getStatusSync(statusId);
        if (status.projectId !== projectId) {
          throw new ValidationError('Status must belong to the target project.', {
            statusId,
            projectId,
          });
        }
        const source =
          createInput.kind === 'remediation'
            ? this.resolveRemediationSource(
                projectId,
                createInput.trackId ?? null,
                relationList,
                context,
              )
            : undefined;
        return this.storage.createEpicInTransaction(
          {
            projectId,
            trackId: createInput.trackId,
            title: createInput.title,
            description: createInput.description ?? null,
            statusId,
            parentId: createInput.parentId ?? null,
            agentId: createInput.agentId ?? null,
            createdBy: createInput.createdBy,
            skillsRequired: createInput.skillsRequired ?? null,
            tags: createInput.tags ?? [],
            data: createInput.data ?? null,
            kind: createInput.kind,
            ...source,
          },
          (created) => (prepared = this.prepareEpicCreatedEvent(created, context, names)),
          (created) => {
            if (relationList.length > 0) {
              relationWorkspaceId = this.attachEpicRelations(created, relationList, context);
            }
            if (externalTaskLink) {
              this.storage.setEpicExternalTaskLinkInTransaction(
                created.id,
                externalTaskLink,
                (link) => (preparedLink = this.prepareExternalLinkChanged(link, 'set')),
                this.linkWriteOptions(),
              );
            }
          },
        );
      });
    } else {
      epic = await this.storage.createEpicForProject(
        projectId,
        createInput,
        (created) => (prepared = this.prepareEpicCreatedEvent(created, context, names)),
      );
    }

    const events = this.preparedCreatedEvents(epic.id, prepared);
    if (preparedLink) events.push(preparedLink);
    const hints = this.relationHints(relationWorkspaceId);
    if (externalTaskLink) {
      hints.push(...this.linkScopeHints(project?.workspaceId));
    }
    this.afterEpicCommit({ events, hints });

    return epic;
  }

  private prepareExternalLinkChanged(
    link: ExternalTaskLink,
    change: 'set' | 'clear',
  ): PreparedEvent<'epic.external_link.changed'> {
    return this.eventsService.prepareCommitted('epic.external_link.changed', {
      epicId: link.epicId,
      projectId: link.projectId,
      linkId: link.id,
      change,
    });
  }

  private relationHints(workspaceId: string | null | undefined): EpicHint[] {
    return workspaceId ? [{ name: 'epic.relations.invalidated', payload: { workspaceId } }] : [];
  }

  private linkScopeHints(workspaceId: string | undefined): EpicHint[] {
    return workspaceId
      ? [{ name: 'epic.time.scope.invalidated', payload: { workspaceId, externalLinks: true } }]
      : [];
  }

  private async resolveEpicWriteProject(projectId: string): Promise<Project | undefined> {
    try {
      return await this.storage.getProject(projectId);
    } catch (error) {
      this.logger.warn({ projectId, error }, 'Failed to resolve project before epic write');
      return undefined;
    }
  }

  private resolveRemediationSource(
    projectId: string,
    trackId: string | null,
    relations: EpicRelationInputOperation[],
    context?: EpicOperationContext,
  ): Pick<Epic, 'remediatesEpicId' | 'remediatesTaskId'> {
    const relatedIndexes = relations.flatMap((entry, index) =>
      entry.relation === 'related' ? [index] : [],
    );
    if (relatedIndexes.length === 0) {
      throw new ValidationError('A remediation requires exactly one related epic.');
    }
    if (relatedIndexes.length > 1) {
      throw sourceRefusal('A remediation requires exactly one related epic.', relatedIndexes[1]);
    }
    const [relatedIndex] = relatedIndexes;
    let target: Pick<Epic, 'id'>;
    let root: Epic;
    try {
      target = resolveEpicRelationTargetSync(
        this.storage,
        { projectId },
        relations[relatedIndex].relatedEpicId,
        trackScopeFor(trackId),
      );
      root = this.storage.getEpicSync(target.id);
      const visited = new Set<string>();
      while (root.parentId) {
        if (visited.has(root.id)) throw new ValidationError('Cyclic remediation source hierarchy.');
        visited.add(root.id);
        root = this.storage.getEpicSync(root.parentId);
      }
      if (root.projectId !== projectId || root.trackId !== trackId)
        throw new NotFoundError('Related Epic');
      this.assertInContextTrack(root, root.id, context);
    } catch (error) {
      throw this.indexRelationError(error, relatedIndex);
    }
    if (root.kind === 'backlog') {
      throw sourceRefusal(
        'A backlog epic is not reviewed work. Relate the remediation to the reviewed epic.',
        relatedIndex,
        { code: REMEDIATION_SOURCE_ERROR_CODES.notDelivery },
      );
    }
    if (root.kind === 'remediation') {
      const remediatesEpicId = this.remediatedEpicId(root, projectId, trackId);
      if (!remediatesEpicId)
        throw sourceRefusal(
          'The reviewed epic behind this remediation is deleted or in another track. Relate the new epic to a reviewed epic of this track, or create it without a kind.',
          relatedIndex,
          { code: REMEDIATION_SOURCE_ERROR_CODES.originalUnavailable },
        );
      return { remediatesEpicId, remediatesTaskId: null };
    }
    return {
      remediatesEpicId: root.id,
      remediatesTaskId: target.id === root.id ? null : target.id,
    };
  }

  /** The epic that the remediation fixes, when it still exists in this project and track. */
  private remediatedEpicId(
    { remediatesEpicId }: Epic,
    projectId: string,
    trackId: string | null,
  ): string | undefined {
    if (!remediatesEpicId) return undefined;
    try {
      const original = this.storage.getEpicSync(remediatesEpicId);
      return original.projectId === projectId && original.trackId === trackId
        ? original.id
        : undefined;
    } catch (error) {
      if (error instanceof NotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Resolves every relation target (rejecting duplicate resolved targets),
   * then writes each relation in input order inside the caller's create
   * transaction; any throw rolls back the Epic, its tags, every relation, and
   * the durable epic.created event. Relation errors carry the failing input
   * index, and a second eligible Related time route from the new Epic becomes
   * a create-specific route conflict instead of a displacement confirmation.
   */
  private attachEpicRelations(
    created: Epic,
    relationList: EpicRelationInputOperation[],
    context?: EpicOperationContext,
  ): string {
    const resolvedTargets: Array<{ index: number; id: string }> = [];
    const seenTargetIds = new Set<string>();
    for (let index = 0; index < relationList.length; index += 1) {
      const relationInput = relationList[index];
      let target: Pick<Epic, 'id'>;
      try {
        target =
          created.remediatesEpicId && relationInput.relation === 'related'
            ? { id: created.remediatesEpicId }
            : resolveEpicRelationTargetSync(
                this.storage,
                created.id,
                relationInput.relatedEpicId,
                context?.actor ? trackScopeFor(created.trackId) : undefined,
              );
      } catch (error) {
        throw this.indexRelationError(error, index);
      }
      if (seenTargetIds.has(target.id)) {
        throw this.indexRelationError(
          new ValidationError(
            'Duplicate related Epic in the relations list; each target Epic may appear once.',
            { duplicateRelatedEpicId: target.id },
          ),
          index,
        );
      }
      seenTargetIds.add(target.id);
      resolvedTargets.push({ index, id: target.id });
    }

    let workspaceId: string | null = null;
    for (const resolved of resolvedTargets) {
      try {
        const result = this.storage.setEpicRelationInTransaction(
          {
            epicId: created.id,
            relatedEpicId: resolved.id,
            type: relationList[resolved.index].relation,
            createdBy: context?.actor?.type === 'agent' ? 'agent' : 'user',
            createdByAgentId: context?.actor?.type === 'agent' ? context.actor.id : null,
          },
          context?.actor ? { actor: context.actor } : { trustedLocalHuman: true },
        );
        workspaceId = result.workspaceId;
      } catch (error) {
        if (error instanceof RelationConfirmationRequiredError) {
          const currentEffect = error.details?.currentEffect as
            | RelationRouteEffectFacts
            | undefined;
          const conflictingRelationIndex = currentEffect
            ? (resolvedTargets.find(
                (candidate) =>
                  candidate.id === currentEffect.targetEpicId && candidate.index < resolved.index,
              )?.index ?? null)
            : null;
          throw new RelationRouteConflictError(
            resolved.index,
            conflictingRelationIndex,
            currentEffect ?? { sourceEpicId: created.id, targetEpicId: resolved.id },
          );
        }
        throw this.indexRelationError(error, resolved.index);
      }
    }
    if (!workspaceId) {
      throw new StorageError('Epic relation creation did not resolve its workspace scope.');
    }
    return workspaceId;
  }

  private indexRelationError(error: unknown, index: number): unknown {
    if (error instanceof AppError) {
      return new IndexedRelationError(index, error);
    }
    return error;
  }

  /** A caller that is bound to a track sees only the epics of that track. */
  private assertInContextTrack(
    epic: Pick<Epic, 'trackId'>,
    id: string,
    context?: EpicOperationContext,
  ): void {
    if (context?.trackId !== undefined && epic.trackId !== context.trackId) {
      throw new NotFoundError('Epic', id);
    }
  }

  async updateEpic(
    id: string,
    data: UpdateEpicOperationInput,
    expectedVersion: number,
    context?: EpicOperationContext,
  ): Promise<Epic> {
    return (await this.updateEpicWithDescriptionEditOutcome(id, data, expectedVersion, context))
      .epic;
  }

  /**
   * Call outside an outer storage transaction so announcements follow the owning commit.
   */
  private async updateEpicWithDescriptionEditOutcome(
    id: string,
    data: UpdateEpicOperationInput,
    expectedVersion: number,
    context?: EpicOperationContext,
    autoCleanStatusIds?: readonly string[],
  ): Promise<{
    epic: Epic;
    clearedSubEpics: EpicAgentCascadeUpdateResult['clearedSubEpics'];
    descriptionEdit?: EpicDescriptionEditOutcome;
    externalTask?: EpicExternalTaskOutcome;
  }> {
    const before = await this.storage.getEpic(id);
    this.assertInContextTrack(before, id, context);
    // Admit before emitting epic change-name lookup warnings.
    this.gate.assertWritable(before.projectId);

    const { descriptionEdits, appendDescription, externalTask, ...updateData } = data;
    // Lines already stored stay byte-identical; only new or changed lines are wrapped.
    const wrapNewLines = context?.actor
      ? (text: string) => wrapLongProseLines(text, new Set((before.description ?? '').split('\n')))
      : undefined;
    let descriptionEdit: EpicDescriptionEditOutcome | undefined;
    if (descriptionEdits !== undefined || appendDescription !== undefined) {
      descriptionEdit = applyEpicDescriptionEdits({
        text: before.description,
        edits: descriptionEdits ?? [],
        append: appendDescription,
        finalize: wrapNewLines,
      });
      updateData.description = descriptionEdit.text;
    } else if (wrapNewLines && typeof updateData.description === 'string') {
      updateData.description = wrapNewLines(updateData.description);
    }

    // Enforce 1-level hierarchy: a child with sub-epics cannot be moved under another parent
    if (updateData.parentId !== undefined && updateData.parentId !== null) {
      const children = await this.storage.listSubEpics(id, { limit: 1 });
      if (children.items.length > 0) {
        throw new ValidationError(
          'Cannot move an epic that has sub-epics under another parent (one-level hierarchy).',
          { epicId: id, parentId: updateData.parentId },
        );
      }
    }

    const autoCleanIds =
      autoCleanStatusIds ?? this.settingsService.getAutoCleanStatusIds(before.projectId);
    const shouldCascade =
      !!updateData.statusId &&
      updateData.statusId !== before.statusId &&
      autoCleanIds.includes(updateData.statusId);
    if (shouldCascade) {
      updateData.agentId = null;
    }

    const changeNames = await this.resolveEpicUpdatedChangeNames(
      before,
      {
        statusId: updateData.statusId ?? before.statusId,
        agentId: updateData.agentId !== undefined ? updateData.agentId : before.agentId,
        parentId: updateData.parentId !== undefined ? updateData.parentId : before.parentId,
      },
      updateData,
    );

    let projectName: string | undefined;
    let projectWorkspaceId: string | undefined;
    try {
      const project = await this.storage.getProject(before.projectId);
      projectName = project.name;
      projectWorkspaceId = project.workspaceId;
    } catch (error) {
      this.logger.warn(
        { epicId: before.id, projectId: before.projectId, error },
        'Failed to resolve project name for epic.updated',
      );
    }

    let prepared: PreparedEvent<'epic.updated'> | null = null;
    let preparedLink: PreparedEvent<'epic.external_link.changed'> | null = null;
    const eventFactory = (current: Epic, previous: Epic, linkOutcome?: EpicExternalTaskOutcome) => {
      this.assertInContextTrack(previous, id, context);
      const changes = this.buildEpicChanges(previous, current, updateData, changeNames);
      if (linkOutcome) {
        const key = this.projectExternalTaskSourceSummary(linkOutcome.link).remoteKey;
        const { id: linkId } = linkOutcome.link;
        if (linkOutcome.rebound) {
          changes.externalTask = {
            previous: linkId,
            current: linkId,
            previousKey: key,
            currentKey: key,
          };
        } else if (linkOutcome.change === 'set') {
          changes.externalTask = { previous: null, current: linkId, currentKey: key };
        } else {
          changes.externalTask = { previous: linkId, current: null, previousKey: key };
        }
      }
      const tagsChanged = !this.haveSameExactTags(previous.tags, current.tags);
      if (Object.keys(changes).length === 0 && !tagsChanged) {
        return null;
      }
      prepared = this.prepareEpicUpdated(current, changes, projectName, this.eventActor(context));
      return prepared;
    };

    let result: EpicAgentCascadeUpdateResult & { externalTask?: EpicExternalTaskOutcome };
    if (externalTask) {
      result = await this.withReleasedProjectionsLocked(id, externalTask, (lockedProjectionIds) =>
        this.storage.updateLinkedEpic(
          {
            epicId: id,
            data: updateData,
            expectedVersion,
            change: externalTask,
            lockedProjectionIds,
            clearSubEpicAgents: shouldCascade,
            linkOptions: this.linkWriteOptions(),
          },
          {
            epic: eventFactory,
            link: (link) =>
              (preparedLink = this.prepareExternalLinkChanged(
                link,
                'clear' in externalTask ? 'clear' : 'set',
              )),
          },
        ),
      );
    } else if (shouldCascade) {
      result = await this.storage.updateEpicAndClearSubEpicAgents(
        id,
        updateData,
        expectedVersion,
        eventFactory,
      );
    } else {
      result = {
        epic: await this.storage.updateEpic(id, updateData, expectedVersion, eventFactory),
        clearedSubEpics: [],
      };
    }

    const { epic: updated, clearedSubEpics, externalTask: linkOutcome } = result;
    const events: PreparedEvent[] = [];
    if (prepared) events.push(prepared);
    if (preparedLink) events.push(preparedLink);
    const hints = linkOutcome ? this.linkScopeHints(projectWorkspaceId) : [];
    if (
      projectWorkspaceId &&
      updateData.parentId !== undefined &&
      before.parentId !== updated.parentId
    ) {
      hints.push({
        name: 'epic.time.scope.invalidated',
        payload: { workspaceId: projectWorkspaceId },
      });
    }
    this.afterEpicCommit({
      events,
      broadcasts: clearedSubEpics.map(({ epic, previousAgentId }) => ({
        projectId: epic.projectId,
        type: 'updated',
        data: {
          epic: this.buildEpicSnapshot(epic),
          changes: { agentId: { previous: previousAgentId, current: null } },
        },
      })),
      hints,
    });

    return {
      epic: updated,
      clearedSubEpics,
      descriptionEdit,
      externalTask: linkOutcome,
    };
  }

  /**
   * Runs `write` while it holds the projection lock of every managed projection
   * that the link change releases, so a release never lands between a
   * projection's admission and its vendor call. `write` reads the set again in
   * its transaction and throws `ProjectionLockCoverageError` for a projection
   * that it did not get; `runCovering` then retries with the wider set. The
   * locks are taken before the transaction opens.
   */
  private async withReleasedProjectionsLocked<T>(
    epicId: string,
    change: EpicExternalTaskChange,
    write: (lockedIds: readonly string[]) => Promise<T>,
  ): Promise<T> {
    return this.projectionLock.runCovering(
      await this.storage.listProjectionIdsReleasedByEpicLinkChange(epicId, change),
      write,
      () =>
        new AppError(
          'Managed subtask sync keeps adding subtasks for this epic; try again.',
          'MANAGED_SUBTASK_SYNC_BUSY',
          409,
          { epicId, retryable: true },
        ),
    );
  }

  /** On a claimed VM every project is home's: its link writes leave receipts for home. */
  private linkWriteOptions(): ExternalTaskLinkWriteOptions {
    return { vmHosted: this.host.isClaimedHost() };
  }

  async updateEpicWithOutcome(
    id: string,
    data: UpdateEpicOperationInput,
    expectedVersion: number,
    context?: EpicOperationContext,
  ): Promise<{ epic: Epic; outcome: UpdateEpicOutcome }> {
    const before = await this.storage.getEpic(id);

    const {
      epic: updated,
      descriptionEdit,
      externalTask,
    } = await this.updateEpicWithDescriptionEditOutcome(id, data, expectedVersion, context);

    const statusChanged = before.statusId !== updated.statusId;
    const agentUnchanged = before.agentId === updated.agentId;

    let previousAssigneeAgent: { id: string; name: string } | null = null;
    if (before.agentId) {
      try {
        const agent = await this.storage.getAgent(before.agentId);
        previousAssigneeAgent = { id: agent.id, name: agent.name };
      } catch {
        // Agent may have been deleted; leave null
      }
    }

    return {
      epic: updated,
      outcome: {
        statusChanged,
        agentUnchanged,
        previousAssigneeAgent,
        descriptionEdit,
        ...(externalTask ? { externalTask } : {}),
      },
    };
  }

  async transferEpicGroup(transfer: EpicGroupTransfer): Promise<Epic[]> {
    const events: PreparedEvent<'epic.updated'>[] = [];
    const moved = await this.storage.transferEpicGroup(
      transfer,
      (projectId) => this.settingsService.getAutoCleanStatusIds(projectId),
      (current, previous, names) => {
        const changes = this.buildEpicChanges(previous, current, undefined, names);
        const event = this.prepareEpicUpdated(current, changes, names.projectName);
        events.push(event);
        return event;
      },
    );
    this.afterEpicCommit({ events });
    return moved;
  }

  async bulkUpdateEpics(
    updates: Array<{ id: string; statusId?: string; agentId?: string | null; version: number }>,
    expectedParentId: string | null = null,
    context?: EpicOperationContext,
  ): Promise<Epic[]> {
    const seen = new Set<string>();
    let projectId: string | null = null;
    let autoCleanIds: readonly string[] = [];
    let eventProject: Promise<Project | undefined> | undefined;

    for (const update of updates) {
      if (seen.has(update.id)) {
        throw new ValidationError('Duplicate epic id in bulk update payload', {
          epicId: update.id,
        });
      }
      seen.add(update.id);

      if (typeof update.version !== 'number') {
        throw new ValidationError('version is required for bulk epic updates', {
          epicId: update.id,
        });
      }

      const current = await this.storage.getEpic(update.id);

      if (projectId === null) {
        projectId = current.projectId;
        autoCleanIds = this.settingsService.getAutoCleanStatusIds(projectId);
      } else if (current.projectId !== projectId) {
        throw new ValidationError('All epics in a bulk update must belong to the same project', {
          epicId: current.id,
          projectId: current.projectId,
          expectedProjectId: projectId,
        });
      }
      if (
        expectedParentId &&
        current.id !== expectedParentId &&
        current.parentId !== expectedParentId
      ) {
        throw new ValidationError('Epic is not part of the requested parent hierarchy', {
          epicId: current.id,
          parentId: current.parentId,
          expectedParentId,
        });
      }

      this.assertEpicVersion(current, update.version);
      const status = await this.storage.getStatus(update.statusId ?? current.statusId);
      if (status.projectId !== projectId) {
        throw new ValidationError('Status must belong to the target project.', {
          statusId: status.id,
          projectId,
        });
      }
      const { agentId } = update;
      // Auto-clean clears the assignee only when the row moves into such a status, as a
      // single epic update does. A row that stays in one keeps an explicit assignment.
      const entersAutoClean = status.id !== current.statusId && autoCleanIds.includes(status.id);
      const setsAssignee = agentId != null && !entersAutoClean;
      if (setsAssignee) {
        const agent = await this.storage.getAgent(agentId);
        if (agent.projectId !== projectId) {
          throw new ValidationError('Agent must belong to the same project as the epic.', {
            projectId,
            agentProjectId: agent.projectId,
            agentId: agent.id,
          });
        }
      }

      const requestedAgentId = agentId !== undefined && entersAutoClean ? null : agentId;
      const targetAgentId = requestedAgentId === undefined ? current.agentId : requestedAgentId;
      // An earlier parent cascade can turn a same-assignee request into a write.
      if (status.id === current.statusId && targetAgentId === current.agentId && !setsAssignee) {
        continue;
      }

      eventProject ??= this.resolveEpicWriteProject(projectId);
      const project = await eventProject;
      const fields = epicUpdatedStoredFields.safeParse({
        epicId: current.id,
        projectId: current.projectId,
        parentId: current.parentId ?? null,
        // The lowest version the row's event can carry: this request's cascade only raises it.
        version: current.version + 1,
        epicTitle: current.title,
        projectName: project?.name,
      });
      if (!fields.success) {
        throw new ValidationError('Stored epic fields cannot form an update event', {
          epicId: current.id,
          issues: fields.error.issues,
        });
      }
    }

    const results: Epic[] = [];
    const cascadedVersions = new Map<
      string,
      EpicAgentCascadeUpdateResult['clearedSubEpics'][number]
    >();
    for (const update of updates) {
      const current = await this.storage.getEpic(update.id);
      const cascade = cascadedVersions.get(update.id);
      const expectedVersion =
        cascade?.previousVersion === update.version ? cascade.epic.version : update.version;
      this.assertEpicVersion(current, expectedVersion);

      const targetStatusId = update.statusId ?? current.statusId;
      const payload: UpdateEpic = {};
      if (update.statusId !== undefined) {
        payload.statusId = update.statusId;
      }
      if (update.agentId !== undefined) {
        // An explicit bulk assignment resolves to null when the row moves into an auto-clean status.
        const entersAutoClean =
          targetStatusId !== current.statusId && autoCleanIds.includes(targetStatusId);
        payload.agentId = entersAutoClean ? null : update.agentId;
      }
      const targetAgentId = payload.agentId === undefined ? current.agentId : payload.agentId;
      if (targetStatusId === current.statusId && targetAgentId === current.agentId) {
        continue;
      }
      const outcome = await this.updateEpicWithDescriptionEditOutcome(
        update.id,
        payload,
        expectedVersion,
        context,
        autoCleanIds,
      );
      results.push(outcome.epic);
      for (const cleared of outcome.clearedSubEpics) {
        cascadedVersions.set(cleared.epic.id, cleared);
      }
    }

    return results;
  }

  private assertEpicVersion(epic: Epic, expectedVersion: number): void {
    if (epic.version !== expectedVersion) {
      throw new OptimisticLockError('Epic', epic.id, {
        expectedVersion,
        actualVersion: epic.version,
      });
    }
  }

  async deleteEpic(
    id: string,
    context?: EpicOperationContext,
    expectedParentId?: string,
  ): Promise<void> {
    const prepared: Array<PreparedEvent<'epic.deleted'>> = [];
    let workspaceId: string | null = null;
    await this.storage.deleteEpic(
      id,
      (deleted, currentWorkspaceId) => {
        this.assertInContextTrack(deleted, id, context);
        workspaceId = currentWorkspaceId;
        const event = this.eventsService.prepareCommitted('epic.deleted', {
          epicId: deleted.id,
          projectId: deleted.projectId,
          trackId: deleted.trackId ?? null,
          title: deleted.title,
          parentId: deleted.parentId ?? null,
          actor: this.eventActor(context),
        });
        prepared.push(event);
        return event;
      },
      expectedParentId,
    );

    if (!workspaceId) {
      this.logger.error({ epicId: id }, 'Committed epic deletion is missing its workspace scope');
    }
    this.afterEpicCommit({
      events: prepared,
      hints: this.relationHints(workspaceId),
    });
  }

  /**
   * Creates a comment on an epic with project-boundary validation and event publication.
   * This path is used when caller identity is known (agent/guest id + type).
   */
  async addEpicComment(
    epicId: string,
    projectId: string,
    content: string,
    authorId: string,
    authorType: 'agent' | 'guest',
  ): Promise<EpicComment> {
    const storedContent = wrapLongProseLines(content);
    const epic = await this.storage.getEpic(epicId);

    if (epic.projectId !== projectId) {
      throw new ValidationError(`Epic ${epicId} does not belong to project ${projectId}.`, {
        epicId,
        projectId,
        epicProjectId: epic.projectId,
      });
    }

    if (authorType === 'agent') {
      const agent = await this.storage.getAgent(authorId);
      const trackId = agent.trackId ?? null;
      if ((epic.trackId ?? null) !== trackId) throw new NotFoundError('Epic', epicId);
      return this.addExactAgentEpicComment(
        epicId,
        projectId,
        storedContent,
        authorId,
        agent.name,
        trackId,
      );
    }
    if (epic.trackId != null) throw new NotFoundError('Epic', epicId);
    const { name: authorName } = await this.storage.getGuest(authorId);

    const comment = await this.storage.createEpicComment(
      { epicId, authorName, content: storedContent },
      (_stored, committedEpic) => {
        this.assertInContextTrack(committedEpic, epicId, { trackId: null });
        return null;
      },
    );

    // Publish epic.comment.created event (best-effort)
    try {
      let projectName: string | undefined;
      try {
        const project = await this.storage.getProject(projectId);
        projectName = project.name;
      } catch {
        /* graceful */
      }

      await this.eventsService.publish('epic.comment.created', {
        commentId: comment.id,
        epicId,
        projectId,
        trackId: epic.trackId ?? null,
        parentId: epic.parentId ?? null,
        authorName,
        content: comment.content,
        actor: { type: authorType, id: authorId },
        projectName,
        epicTitle: epic.title,
        recipientIds: [],
      });
    } catch (error) {
      this.logger.error(
        { commentId: comment.id, epicId, projectId, error },
        'Failed to publish epic.comment.created event',
      );
    }

    return comment;
  }

  /**
   * Exact-agent comments are one-time Epic-time task touches: their factual event
   * and delivery rows commit atomically with the comment, or the comment rolls back.
   */
  private async addExactAgentEpicComment(
    epicId: string,
    projectId: string,
    content: string,
    agentId: string,
    authorName: string,
    trackId: string | null,
  ): Promise<EpicComment> {
    let projectName: string | undefined;
    try {
      const project = await this.storage.getProject(projectId);
      projectName = project.name;
    } catch {
      /* graceful */
    }

    let prepared: PreparedEvent<'epic.comment.created'> | null = null;
    const comment = await this.storage.createEpicComment(
      { epicId, authorName, content },
      (stored, committedEpic) => {
        if ((committedEpic.trackId ?? null) !== trackId) throw new NotFoundError('Epic', epicId);
        prepared = this.eventsService.prepareCommitted('epic.comment.created', {
          commentId: stored.id,
          epicId: committedEpic.id,
          projectId: committedEpic.projectId,
          trackId: committedEpic.trackId ?? null,
          parentId: committedEpic.parentId ?? null,
          authorName: stored.authorName,
          content: stored.content,
          actor: { type: 'agent', id: agentId },
          projectName,
          epicTitle: committedEpic.title,
          agentName: stored.authorName,
          recipientIds: [],
        });
        return prepared;
      },
    );

    this.afterEpicCommit({ events: prepared ? [prepared] : [] });

    return comment;
  }

  /**
   * REST-friendly comment creation path used by EpicCommentsController.
   * Preserves existing authorName-based input while still publishing domain events.
   */
  async addEpicCommentFromRest(
    epicId: string,
    authorName: string,
    content: string,
  ): Promise<EpicComment> {
    const epic = await this.storage.getEpic(epicId);
    const comment = await this.storage.createEpicComment({
      epicId,
      authorName,
      content,
    });

    try {
      let projectName: string | undefined;
      try {
        const project = await this.storage.getProject(epic.projectId);
        projectName = project.name;
      } catch {
        /* graceful */
      }

      await this.eventsService.publish('epic.comment.created', {
        commentId: comment.id,
        epicId,
        projectId: epic.projectId,
        trackId: epic.trackId ?? null,
        parentId: epic.parentId ?? null,
        authorName,
        content,
        actor: null,
        projectName,
        epicTitle: epic.title,
        recipientIds: [],
      });
    } catch (error) {
      this.logger.error(
        { commentId: comment.id, epicId, projectId: epic.projectId, error },
        'Failed to publish epic.comment.created event from REST path',
      );
    }

    return comment;
  }

  /**
   * Project-scoped comment deletion for the mobile board RPC. Verifies the epic
   * belongs to `projectId` (cross-project → clean not-found, no leak), then
   * deletes scoped to the owning epic (`WHERE id = ? AND epic_id = ?`). A comment
   * that belongs to another epic — or is already gone — yields a clean not-found.
   * No `epic.comment.deleted` event exists yet (v1 web parity; mobile refreshes).
   */
  async deleteEpicComment(projectId: string, epicId: string, commentId: string): Promise<void> {
    const epic = await this.storage.getEpic(epicId);
    if (epic.projectId !== projectId) {
      throw new NotFoundError('Epic', epicId);
    }

    const deleted = await this.storage.deleteEpicCommentScoped(epicId, commentId);
    if (!deleted) {
      throw new NotFoundError('Comment', commentId);
    }
  }

  /** Deletes a comment by its ID alone; an unknown comment is a no-op. */
  async deleteEpicCommentById(commentId: string): Promise<void> {
    await this.storage.deleteEpicComment(commentId);
  }

  /**
   * Clears agentId if the target status is configured for auto-clean.
   * Mutates the data object in place before storage operations.
   */
  private applyAutoCleanIfNeeded(
    projectId: string,
    targetStatusId: string | undefined,
    data: { agentId?: string | null },
  ): void {
    if (!targetStatusId) return;

    const autoCleanIds = this.settingsService.getAutoCleanStatusIds(projectId);
    if (autoCleanIds.includes(targetStatusId)) {
      data.agentId = null;
    }
  }

  /**
   * Resolves human-readable names for epic.created event payload.
   * Returns partial object with resolved names; missing lookups are omitted (graceful degradation).
   */
  private async resolveEpicCreatedNames(
    epic: EpicCreatedLookup,
    actor?: EpicOperationContext['actor'],
    knownNames: EpicCreatedNames = {},
  ): Promise<EpicCreatedNames> {
    const result: EpicCreatedNames = { ...knownNames };

    // Resolve status name (if statusId is set)
    if (epic.statusId && !result.statusName) {
      try {
        const status = await this.storage.getStatus(epic.statusId);
        result.statusName = status.label;
      } catch (error) {
        this.logger.warn(
          { epicId: epic.id, statusId: epic.statusId, error },
          'Failed to resolve status name for epic.created',
        );
      }
    }

    // Resolve agent name (if agentId is set)
    if (epic.agentId && !result.agentName) {
      try {
        const agent = await this.storage.getAgent(epic.agentId);
        result.agentName = agent.name;
      } catch (error) {
        this.logger.warn(
          { epicId: epic.id, agentId: epic.agentId, error },
          'Failed to resolve agent name for epic.created',
        );
      }
    }

    // Resolve parent title (if parentId is set)
    if (epic.parentId && !result.parentTitle) {
      try {
        const parent = await this.storage.getEpic(epic.parentId);
        result.parentTitle = parent.title;
        if (parent.agentId) {
          result.parentAgentId = parent.agentId;
          try {
            const parentAgent = await this.storage.getAgent(parent.agentId);
            result.parentAgentName = parentAgent.name;
          } catch (error) {
            this.logger.warn(
              { epicId: epic.id, parentId: epic.parentId, agentId: parent.agentId, error },
              'Failed to resolve parent agent name for epic.created',
            );
          }
        }
      } catch (error) {
        this.logger.warn(
          { epicId: epic.id, parentId: epic.parentId, error },
          'Failed to resolve parent title for epic.created',
        );
      }
    }

    if (actor?.type === 'agent' && epic.createdBy) {
      result.creatorName = epic.createdBy;
    } else if (actor) {
      try {
        if (actor.type === 'agent') {
          const agent = await this.storage.getAgent(actor.id);
          result.creatorName = agent.name;
        } else {
          const guest = await this.storage.getGuest(actor.id);
          result.creatorName = guest.name;
        }
      } catch (error) {
        this.logger.warn(
          { epicId: epic.id, actor, error },
          'Failed to resolve creator name for epic.created',
        );
      }
    }

    return result;
  }

  private eventActor(context?: EpicOperationContext) {
    if (!context?.actor) return null;
    return context.sessionId ? { ...context.actor, sessionId: context.sessionId } : context.actor;
  }

  private prepareEpicCreatedEvent(
    epic: Epic,
    context?: EpicOperationContext,
    names: EpicCreatedNames = {},
  ): PreparedEvent<'epic.created'> {
    return this.eventsService.prepareCommitted('epic.created', {
      epicId: epic.id,
      projectId: epic.projectId,
      trackId: epic.trackId,
      ...(epic.kind && { kind: epic.kind }),
      ...(epic.remediatesEpicId && {
        remediatesEpicId: epic.remediatesEpicId,
        remediatesTaskId: epic.remediatesTaskId,
      }),
      title: epic.title,
      epicTitle: epic.title,
      statusId: epic.statusId ?? null,
      agentId: epic.agentId ?? null,
      parentId: epic.parentId ?? null,
      actor: this.eventActor(context),
      assignmentRecipientIds: this.buildAgentRecipientIds(epic.agentId, context?.actor),
      subEpicRecipientIds: this.buildAgentRecipientIds(names.parentAgentId, context?.actor),
      ...names,
    });
  }

  private async resolveEpicCreatedStatusSnapshot(
    projectId: string,
    statusId?: string,
  ): Promise<{ statusId: string | undefined; statusName: string | undefined }> {
    try {
      if (statusId) {
        const status = await this.storage.getStatus(statusId);
        return { statusId, statusName: status?.label };
      }

      const statuses = await this.storage.listStatuses(projectId, { limit: 1, offset: 0 });
      const defaultStatus = statuses.items[0];
      return {
        statusId: defaultStatus?.id,
        statusName: defaultStatus?.label,
      };
    } catch (error) {
      this.logger.warn(
        { projectId, statusId, error },
        'Failed to resolve status name before epic.created commit',
      );
      return { statusId, statusName: undefined };
    }
  }

  private preparedCreatedEvents(
    epicId: string,
    prepared: PreparedEvent<'epic.created'> | null,
  ): PreparedEvent[] {
    if (!prepared) {
      this.logger.error(
        { epicId },
        'Committed epic creation is missing its required epic.created event',
      );
      return [];
    }
    return [prepared];
  }

  private afterEpicCommit({
    events = [],
    broadcasts = [],
    hints = [],
  }: {
    events?: readonly PreparedEvent[];
    broadcasts?: readonly EpicBroadcastPayload[];
    hints?: readonly EpicHint[];
  }): void {
    for (const event of events) this.eventsService.emitCommitted(event);
    for (const broadcast of broadcasts) this.emitBroadcast(broadcast);
    for (const { name, payload } of hints) this.eventsService.publishHint(name, payload);
  }

  private deriveCreatedBy(context?: EpicOperationContext): string | null {
    return context?.actor?.type === 'agent' && context.creatorAgentName
      ? context.creatorAgentName
      : null;
  }

  private buildAgentRecipientIds(
    agentId: string | null | undefined,
    actor: EpicOperationContext['actor'] | undefined,
  ): string[] {
    if (!agentId) {
      return [];
    }
    if (actor?.type === 'agent' && actor.id === agentId) {
      return [];
    }
    return [agentId];
  }

  private buildEpicSnapshot(epic: Epic) {
    const {
      id,
      projectId,
      title,
      statusId,
      agentId,
      parentId,
      tags,
      version,
      createdAt,
      updatedAt,
    } = epic;
    return {
      id,
      projectId,
      title,
      statusId,
      agentId,
      parentId,
      tags,
      version,
      createdAt,
      updatedAt,
    };
  }

  private haveSameExactTags(left: string[], right: string[]): boolean {
    const leftSet = new Set(left);
    const rightSet = new Set(right);
    return leftSet.size === rightSet.size && [...leftSet].every((tag) => rightSet.has(tag));
  }

  private prepareEpicUpdated(
    epic: Epic,
    changes: EpicUpdatedChanges,
    projectName: string | undefined,
    actor: EpicOperationContext['actor'] = null,
  ): PreparedEvent<'epic.updated'> {
    return this.eventsService.prepareCommitted('epic.updated', {
      epicId: epic.id,
      projectId: epic.projectId,
      trackId: epic.trackId,
      parentId: epic.parentId ?? null,
      version: epic.version,
      epicTitle: epic.title,
      projectName,
      actor,
      recipientIds: this.buildAgentRecipientIds(changes.agentId?.current, actor),
      changes,
    });
  }

  private buildEpicChanges(
    before: Epic,
    after: Epic,
    data?: UpdateEpic,
    names: EpicUpdatedChangeNames = {},
  ): EpicUpdatedChanges {
    const changes: EpicUpdatedChanges = {};
    if (before.kind !== after.kind) {
      changes.kind = { previous: before.kind, current: after.kind };
    }
    if (before.trackId !== after.trackId) {
      changes.trackId = { previous: before.trackId, current: after.trackId };
    }
    if (before.title !== after.title) {
      changes.title = { previous: before.title, current: after.title };
    }
    if (before.description !== after.description) {
      changes.description = {
        previous: before.description ?? null,
        current: after.description ?? null,
      };
    }
    if (before.statusId !== after.statusId) {
      changes.statusId = {
        previous: before.statusId ?? null,
        current: after.statusId ?? null,
        ...names.statusId,
      };
    }
    if (before.agentId !== after.agentId || (data !== undefined && 'agentId' in data)) {
      changes.agentId = {
        previous: before.agentId ?? null,
        current: after.agentId ?? null,
        ...names.agentId,
      };
    }
    if (before.parentId !== after.parentId) {
      changes.parentId = {
        previous: before.parentId ?? null,
        current: after.parentId ?? null,
        ...names.parentId,
      };
    }
    return changes;
  }

  private async resolveEpicUpdatedChangeNames(
    before: Epic,
    after: Pick<Epic, 'statusId' | 'agentId' | 'parentId'>,
    data?: UpdateEpic,
  ): Promise<EpicUpdatedChangeNames> {
    const statusChanged = before.statusId !== after.statusId;
    const agentChanged =
      before.agentId !== after.agentId || (data !== undefined && 'agentId' in data);
    const parentChanged = before.parentId !== after.parentId;

    // Build lookup tasks for parallel execution
    type LookupResult = {
      type: 'prevStatus' | 'currStatus' | 'prevAgent' | 'currAgent' | 'prevParent' | 'currParent';
      value: string;
    };
    const lookupTasks: Promise<LookupResult>[] = [];

    // Status lookups
    if (statusChanged) {
      if (before.statusId) {
        lookupTasks.push(
          this.storage
            .getStatus(before.statusId)
            .then((s) => ({ type: 'prevStatus' as const, value: s.label })),
        );
      }
      if (after.statusId) {
        lookupTasks.push(
          this.storage
            .getStatus(after.statusId)
            .then((s) => ({ type: 'currStatus' as const, value: s.label })),
        );
      }
    }

    // Agent lookups
    if (agentChanged) {
      if (before.agentId) {
        lookupTasks.push(
          this.storage
            .getAgent(before.agentId)
            .then((a) => ({ type: 'prevAgent' as const, value: a.name })),
        );
      }
      if (after.agentId) {
        lookupTasks.push(
          this.storage
            .getAgent(after.agentId)
            .then((a) => ({ type: 'currAgent' as const, value: a.name })),
        );
      }
    }

    // Parent lookups
    if (parentChanged) {
      if (before.parentId) {
        lookupTasks.push(
          this.storage
            .getEpic(before.parentId)
            .then((e) => ({ type: 'prevParent' as const, value: e.title })),
        );
      }
      if (after.parentId) {
        lookupTasks.push(
          this.storage
            .getEpic(after.parentId)
            .then((e) => ({ type: 'currParent' as const, value: e.title })),
        );
      }
    }

    // Execute all lookups in parallel with graceful error handling
    const results = await Promise.allSettled(lookupTasks);

    // Process results into a lookup map
    const resolved: Partial<Record<LookupResult['type'], string>> = {};
    for (const result of results) {
      if (result.status === 'fulfilled') {
        resolved[result.value.type] = result.value.value;
      } else {
        // Log individual failures (graceful degradation)
        this.logger.warn({ error: result.reason }, 'Failed to resolve name for epic.updated event');
      }
    }

    const names: EpicUpdatedChangeNames = {};
    if (statusChanged) {
      names.statusId = {
        previousName: resolved.prevStatus,
        currentName: resolved.currStatus,
      };
    }

    if (agentChanged) {
      names.agentId = {
        previousName: resolved.prevAgent,
        currentName: resolved.currAgent,
      };
    }

    if (parentChanged) {
      names.parentId = {
        previousTitle: resolved.prevParent,
        currentTitle: resolved.currParent,
      };
    }

    return names;
  }

  private emitBroadcast(broadcast: EpicBroadcastPayload): void {
    this.eventEmitter.emit('epic.broadcast', broadcast);
  }
}
