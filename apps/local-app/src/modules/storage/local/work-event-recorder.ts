import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { PreparedEvent } from '../../events/services/durable-event-registry.service';
import { decodeProjectMap } from '../../settings/local/project-settings-slices';
import type { RegistryTemplateMetadataDto } from '../../settings/dtos/settings.dto';
import { workEvents } from '../db/schema';
import type { Epic } from '../models/domain.models';
import type { SessionUsageStore } from '../sessions/session-usage.store';
import type { StorageDelegateContext } from './delegates/base-storage.delegate';

const facts = {
  'epic.created': 'epic_created',
  'epic.updated': 'epic_updated',
  'epic.deleted': 'epic_deleted',
} as const;
type EpicEvent = { [K in keyof typeof facts]: PreparedEvent<K> }[keyof typeof facts];
type Snapshot = Pick<
  Epic,
  'parentId' | 'trackId' | 'statusId' | 'agentId' | 'remediatesEpicId' | 'remediatesTaskId'
> & {
  rootId: string;
  rootKind: Epic['kind'];
};
type AgentSnapshot = {
  id: string;
  name: string;
  role: string | null;
  provider: string;
  model: string | null;
};

function isEpicEvent(event: PreparedEvent): event is EpicEvent {
  return Object.hasOwn(facts, event.name);
}

type Change = { previous: string | null; current: string | null };
function changed(change?: Change): change is Change {
  return change !== undefined && change.previous !== change.current;
}

/** The value before the event: none at create, else the changed value or the unchanged one. */
function fromValue(created: boolean, change: Change | undefined, current: string | null) {
  if (created) return null;
  if (changed(change)) return change.previous;
  return current;
}

export class WorkEventRecorder {
  private readonly logger = new Logger(WorkEventRecorder.name);

  constructor(private readonly context: StorageDelegateContext) {}

  record(event: PreparedEvent): void {
    if (!isEpicEvent(event)) return;
    const changes = event.name === 'epic.updated' ? event.payload.changes : undefined;
    if (
      changes &&
      ![changes.statusId, changes.agentId, changes.parentId, changes.trackId, changes.kind].some(
        changed,
      )
    ) {
      return;
    }

    const { epicId, projectId, actor } = event.payload;
    const epic = this.snapshot(epicId, projectId);
    const created = event.name === 'epic.created';
    const deleted = event.name === 'epic.deleted';
    const fromStatusId = fromValue(created, changes?.statusId, epic.statusId);
    const toStatusId = deleted ? null : epic.statusId;
    const fromAgentId = fromValue(created, changes?.agentId, epic.agentId);
    const toAgentId = deleted ? null : epic.agentId;
    const actorAgentId = actor?.type === 'agent' ? actor.id : null;
    const agents = this.enrich(event, () =>
      this.agentSnapshots(event, [actorAgentId, fromAgentId, toAgentId]),
    );
    const caller = actorAgentId && agents ? agents.get(actorAgentId) : undefined;
    const before = fromAgentId && agents ? agents.get(fromAgentId) : undefined;
    const after = toAgentId && agents ? agents.get(toAgentId) : undefined;
    const fromStatusLabel = this.statusLabel(fromStatusId);
    const row: typeof workEvents.$inferSelect = {
      id: randomUUID(),
      projectId,
      sourceEventId: event.id,
      recordedAt: new Date().toISOString(),
      occurredAt: event.publishedAt,
      fact: facts[event.name],
      epicId,
      parentEpicId: epic.parentId,
      rootEpicId: epic.rootId,
      rootKind: epic.rootKind,
      remediatesEpicId: epic.remediatesEpicId,
      remediatesTaskId: epic.remediatesTaskId,
      trackId: epic.trackId,
      actorType: actor?.type ?? null,
      actorAgentId,
      actorSessionId: actor?.sessionId ?? null,
      actorRunId: actor?.sessionId
        ? this.enrich(event, () => this.openRun(actor.sessionId!, projectId))
        : null,
      actorName: caller?.name ?? null,
      actorRole: caller?.role ?? null,
      actorProvider: caller?.provider ?? null,
      actorModel: caller?.model ?? null,
      fromStatusId,
      fromStatusLabel,
      toStatusId,
      toStatusLabel: toStatusId === fromStatusId ? fromStatusLabel : this.statusLabel(toStatusId),
      fromAgentId,
      fromAgentName: before?.name ?? null,
      fromAgentRole: before?.role ?? null,
      fromAgentProvider: before?.provider ?? null,
      fromAgentModel: before?.model ?? null,
      toAgentId,
      toAgentName: after?.name ?? null,
      toAgentRole: after?.role ?? null,
      toAgentProvider: after?.provider ?? null,
      toAgentModel: after?.model ?? null,
      detailJson: this.enrich(event, () => this.detail(event, epic.parentId)),
    };
    this.context.db.insert(workEvents).values(row).run();
  }

  private snapshot(epicId: string, projectId: string): Snapshot {
    const row = this.context.rawClient
      .prepare<[string, string, string], Snapshot>(
        `
      WITH RECURSIVE ancestors(id, parent_id) AS (
        SELECT id, parent_id FROM epics WHERE id = ? AND project_id = ?
        UNION
        SELECT p.id, p.parent_id FROM epics p JOIN ancestors a ON p.id = a.parent_id
      )
      SELECT e.parent_id AS parentId, e.track_id AS trackId, e.status_id AS statusId, e.agent_id AS agentId,
             root.id AS rootId, root.kind AS rootKind, root.remediates_epic_id AS remediatesEpicId,
             root.remediates_task_id AS remediatesTaskId
      FROM ancestors a JOIN epics root ON root.id = a.id
      JOIN epics e ON e.id = ? AND e.project_id = root.project_id
      WHERE a.parent_id IS NULL`,
      )
      .get(epicId, projectId, epicId);
    if (!row) throw new Error('Missing epic root for work event.');
    return row;
  }

  private get usage(): SessionUsageStore {
    if (!this.context.usage) throw new Error('Missing usage store for work event.');
    return this.context.usage;
  }

  private openRun(sessionId: string, projectId: string): string | null {
    return this.usage.openRunIdSync(sessionId, projectId);
  }

  private statusLabel(id: string | null): string | null {
    if (id === null) return null;
    const row = this.context.rawClient
      .prepare<[string], { label: string }>('SELECT label FROM statuses WHERE id = ?')
      .get(id);
    if (!row) throw new Error('Missing status for work event.');
    return row.label;
  }

  private enrich<T>(event: EpicEvent, read: () => T): T | null {
    try {
      return read();
    } catch {
      this.logger.warn({ eventId: event.id, eventName: event.name });
      return null;
    }
  }

  private agentSnapshots(
    event: EpicEvent,
    ids: [string | null, string | null, string | null],
  ): Map<string, AgentSnapshot> {
    const snapshots = new Map<string, AgentSnapshot>();
    if (!ids.some(Boolean)) return snapshots;
    const rows = this.context.rawClient
      .prepare<(string | null)[], AgentSnapshot>(
        `
      SELECT a.id, a.name, profile.family_slug AS role, provider.name AS provider,
             coalesce(a.model_override, config.model) AS model
      FROM agents a
      JOIN agent_profiles profile ON profile.id = a.profile_id
      JOIN profile_provider_configs config ON config.id = a.provider_config_id
      JOIN providers provider ON provider.id = config.provider_id
      WHERE a.id IN (?, ?, ?)`,
      )
      .all(...ids);
    for (const row of rows) snapshots.set(row.id, row);
    if (ids.some((id) => id !== null && !snapshots.has(id))) {
      this.logger.warn({ eventId: event.id, eventName: event.name });
    }
    return snapshots;
  }

  private detail(event: EpicEvent, parentId: string | null): string | null {
    const { projectId, epicId } = event.payload;
    if (event.name === 'epic.deleted') {
      const runs = this.usage.epicRunTimesSync(projectId, epicId);
      const settledTimeMs = runs.reduce((total, run) => total + run.ms, 0);
      return JSON.stringify({ settledTimeMs, runs });
    }
    if (event.name !== 'epic.created' || parentId !== null) return null;
    const template = decodeProjectMap<RegistryTemplateMetadataDto>(
      this.context.rawClient,
      'registryTemplates',
    )[projectId];
    if (!template || typeof template.templateSlug !== 'string') return null;
    return JSON.stringify({
      templateSlug: template.templateSlug,
      templateVersion:
        typeof template.installedVersion === 'string' ? template.installedVersion : null,
    });
  }
}
