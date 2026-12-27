import type { OperatorRequestCaller } from '../../common/http/operator-request';
import { certificateFingerprint } from '../../common/tls/certificate';
import {
  OPERATOR_CONTROL_SCOPE,
  ROUTED_BINDING_STATES,
  type OperatorScopedContext,
} from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import * as schema from '../storage/db/schema';
import { getRawSqliteClient } from '../storage/db/sqlite-raw';
import { readAbandonedProjects } from '../storage/local/helpers/host-abandoned-projects';
import { OperationError } from './operator-mcp.error';

export interface OperatorProjectOwner {
  projectId: string;
  workspaceId: string;
}

/** What the newest settings of Home allow, and DevChain Cloud has not accepted yet. */
export interface OperatorHeldAccess {
  /** New VMs, and VMs with another certificate. */
  remoteIds: ReadonlySet<string>;
  /** Code reading was turned on. */
  code: boolean;
}

/** The same for an app. Only apps have the limits of workspaces. */
export interface OperatorHeldReach extends OperatorHeldAccess {
  /** Each new or moved project, with its accepted workspaces. An empty list: a new project. */
  projects: ReadonlyMap<string, readonly string[]>;
}

export interface OperatorWorkspaceAuthority {
  context: OperatorScopedContext;
  /** Only the authenticated Home proxy supplies this, never a direct VM call. */
  viaHome?: true;
  // Only authenticated Home routing or a verified fallback assignment supplies the VM map.
  owner:
    | { kind: 'home'; held?: OperatorHeldReach }
    | { kind: 'vm'; remoteId: string; peerId: string; projects: readonly OperatorProjectOwner[] };
}

export function appOperator(
  authority: OperatorWorkspaceAuthority,
  current = () => authority,
): OperatorRequestCaller {
  return {
    kind: 'oauth',
    connectionId: authority.context.connectionTag,
    access: () => {
      const live = current();
      if (live.context.permission !== OPERATOR_CONTROL_SCOPE) return 'read';
      if (!authority.context.routineAnswers || !live.context.routineAnswers) return 'full';
      if (live.owner.kind === 'home') return 'routine';
      return authority.viaHome && live.viaHome ? 'forwarded' : 'full';
    },
  };
}

// A narrowed answer grant does not change ownership of reads or stored result pages.
function identity({ routineAnswers: _right, ...fields }: OperatorScopedContext) {
  return fields;
}

export function denyWorkspace(): never {
  throw new OperationError(
    403,
    'OPERATOR_ACCESS_DENIED',
    'Operation unavailable for this connection.',
  );
}

// A VM's project list can change during a call. Its identity must stay the same.
export function requireSameOperatorCaller(
  original: OperatorWorkspaceAuthority,
  current: OperatorWorkspaceAuthority,
): void {
  if (
    !isDeepStrictEqual(identity(original.context), identity(current.context), {
      skipPrototype: true,
    }) ||
    original.owner.kind !== current.owner.kind ||
    (original.owner.kind === 'vm' &&
      (current.owner.kind !== 'vm' ||
        original.owner.remoteId !== current.owner.remoteId ||
        original.owner.peerId !== current.owner.peerId))
  )
    denyWorkspace();
}

/** An app keeps a moved project only if it had each workspace of this project. */
function isHeld({ context, owner }: OperatorWorkspaceAuthority, projectId: string): boolean {
  const accepted = owner.kind === 'home' && owner.held?.projects.get(projectId);
  if (!accepted) return false;
  const { effective } = context.policy;
  return (
    !accepted.length ||
    (effective.kind === 'selected' && !accepted.every((id) => effective.workspaceIds.includes(id)))
  );
}

export function resourceId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.trim() !== value) denyWorkspace();
  return value;
}

const tables = {
  agent: schema.agents,
  epic: schema.epics,
  profile: schema.agentProfiles,
  prompt: schema.prompts,
  review: schema.reviews,
  schedule: schema.scheduledEpics,
  status: schema.statuses,
  subscriber: schema.automationSubscribers,
  team: schema.teams,
  track: schema.tracks,
  watcher: schema.terminalWatchers,
  link: schema.externalTaskLinks,
  connection: schema.integrationConnections,
};

type Entity =
  | keyof typeof tables
  | 'providerConfig'
  | 'record'
  | 'comment'
  | 'reviewComment'
  | 'session';

@Injectable()
export class OperatorWorkspaceReader {
  constructor(@Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database) {}

  remoteOwner(authority: OperatorWorkspaceAuthority, remoteId: string) {
    const { owner } = authority;
    if (owner.kind !== 'home' || owner.held?.remoteIds.has(remoteId)) denyWorkspace();
    const { remotes, projects, remoteProjectBindings: bindings } = schema;
    const remote = this.db
      .select({ certificate: remotes.tlsCertificate })
      .from(remotes)
      .where(eq(remotes.id, remoteId))
      .get();
    if (!remote?.certificate) denyWorkspace();
    const selection = authority.context.policy.effective;
    const assignments = this.db
      .select({ projectId: projects.id, workspaceId: projects.workspaceId, state: bindings.state })
      .from(bindings)
      .innerJoin(projects, eq(bindings.projectId, projects.id))
      .where(eq(bindings.remoteId, remoteId))
      .all()
      .filter(
        (row) =>
          ROUTED_BINDING_STATES.has(row.state) &&
          !isHeld(authority, row.projectId) &&
          (selection.kind === 'entire' || selection.workspaceIds.includes(row.workspaceId)),
      )
      .map(({ projectId, workspaceId }) => ({ projectId, workspaceId }));
    if (selection.kind === 'selected' && !assignments.length) denyWorkspace();
    return {
      kind: 'vm' as const,
      remoteId,
      peerId: certificateFingerprint(remote.certificate),
      projects: assignments,
    };
  }

  snapshot(authority: OperatorWorkspaceAuthority): OperatorWorkspaceResources {
    return new OperatorWorkspaceResources(this.db, authority);
  }
}

// One synchronous snapshot per decision. Never cache row ownership across requests or awaits.
export class OperatorWorkspaceResources {
  readonly projects = new Map<string, string>();
  readonly workspaces = new Set<string>();
  readonly entire: boolean;
  private readonly remote = new Set<string>();
  private readonly references = new Map<string, string>();
  private readonly historyOwners = new Map<string, string | null>();
  private readonly historySessions = new Map<
    string,
    Pick<typeof schema.sessions.$inferSelect, 'agentId' | 'epicId'> | null
  >();

  constructor(
    private readonly db: BetterSQLite3Database,
    authority: OperatorWorkspaceAuthority,
  ) {
    const { context, owner } = authority;
    const selection = context.policy.effective;
    this.entire = selection.kind === 'entire';
    const allowed = selection.kind === 'selected' ? new Set(selection.workspaceIds) : null;
    const { projects, projectWorkspaces, remoteProjectBindings: bindings } = schema;
    const rows = db
      .select({ projectId: projects.id, workspaceId: projects.workspaceId, state: bindings.state })
      .from(projects)
      .leftJoin(bindings, eq(bindings.projectId, projects.id))
      .all();
    if (owner.kind === 'home') {
      for (const { id } of db.select({ id: projectWorkspaces.id }).from(projectWorkspaces).all()) {
        if (!allowed || allowed.has(id)) this.workspaces.add(id);
      }
      for (const row of rows) {
        if (row.state && ROUTED_BINDING_STATES.has(row.state)) this.remote.add(row.projectId);
        if (this.workspaces.has(row.workspaceId) && !isHeld(authority, row.projectId))
          this.projects.set(row.projectId, row.workspaceId);
      }
    } else {
      resourceId(owner.remoteId);
      resourceId(owner.peerId);
      const abandoned = new Set(readAbandonedProjects(getRawSqliteClient(db)));
      const local = new Set(
        rows
          .filter((row) => !row.state || !ROUTED_BINDING_STATES.has(row.state))
          .map((row) => row.projectId),
      );
      const seen = new Set<string>();
      for (const { projectId, workspaceId } of owner.projects) {
        if (seen.has(resourceId(projectId))) denyWorkspace();
        seen.add(projectId);
        if (
          !local.has(projectId) ||
          abandoned.has(projectId) ||
          (allowed && !allowed.has(workspaceId))
        )
          continue;
        this.workspaces.add(resourceId(workspaceId));
        this.projects.set(projectId, workspaceId);
      }
    }
  }

  requireWorkspace(value: unknown): string {
    const id = resourceId(value);
    if (!this.workspaces.has(id)) denyWorkspace();
    return id;
  }

  requireProject(value: unknown): string {
    const id = resourceId(value);
    if (!this.projects.has(id)) denyWorkspace();
    return id;
  }

  requireMessageProject(message: {
    projectId?: unknown;
    agentId?: unknown;
    senderAgentId?: unknown;
  }) {
    const projectId = this.requireProject(message.projectId);
    if (this.ownerOf('agent', message.agentId) !== projectId) denyWorkspace();
    if (message.senderAgentId !== undefined) {
      const sender = this.ownerOf('agent', message.senderAgentId);
      if (this.projects.get(sender) !== this.projects.get(projectId)) denyWorkspace();
    }
    return projectId;
  }

  projectExists(value: unknown): boolean {
    const { projects } = schema;
    return !!this.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, resourceId(value)))
      .get();
  }

  projectAtPath(value: unknown): string {
    const { projects } = schema;
    return this.requireProject(
      this.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.rootPath, resourceId(value)))
        .get()?.id,
    );
  }

  watcher(id: string) {
    const t = schema.terminalWatchers;
    return this.db
      .select({ scope: t.scope, scopeFilterId: t.scopeFilterId })
      .from(t)
      .where(eq(t.id, id))
      .get();
  }

  remoteOperation(value: unknown): string | null {
    const table = schema.remoteOperations;
    const row = this.db
      .select({ projectId: table.projectId })
      .from(table)
      .where(eq(table.id, resourceId(value)))
      .get();
    if (!row || (row.projectId === null && !this.entire)) denyWorkspace();
    return row.projectId;
  }

  managedSubtask(value: unknown): string {
    const table = schema.externalManagedSubtaskLinks;
    const row = this.db
      .select({ connectionId: table.connectionIdSnapshot, epicId: table.epicId })
      .from(table)
      .where(eq(table.id, resourceId(value)))
      .get();
    const projectId = this.ownerOf('connection', row?.connectionId);
    if (row?.epicId && this.ownerOf('epic', row.epicId) !== projectId) denyWorkspace();
    return projectId;
  }

  requireLocal(projectId: string): void {
    if (this.remote.has(projectId)) denyWorkspace();
  }

  ownerOf(kind: Entity, value: unknown): string {
    const id = resourceId(value);
    const key = kind + ':' + id;
    const cached = this.references.get(key);
    if (cached) return cached;
    const projectId = this.requireProject(this.lookup(kind, id));
    this.references.set(key, projectId);
    return projectId;
  }

  matchesHistory(kind: keyof typeof tables | 'session', id: unknown, projectId: string): boolean {
    if (typeof id !== 'string' || !id || id.trim() !== id) return false;
    if (kind === 'session') {
      let session = this.historySessions.get(id);
      if (session === undefined) {
        session = this.sessionReferences(id) ?? null;
        this.historySessions.set(id, session);
      }
      return (
        !session ||
        ((!session.agentId || this.matchesHistory('agent', session.agentId, projectId)) &&
          (!session.epicId || this.matchesHistory('epic', session.epicId, projectId)))
      );
    }
    const key = kind + ':' + id;
    let owner = this.historyOwners.get(key);
    if (owner === undefined) {
      owner = this.lookup(kind, id) ?? null;
      this.historyOwners.set(key, owner);
    }
    return owner === null || owner === projectId;
  }

  private sessionReferences(id: string) {
    const { sessions } = schema;
    return this.db
      .select({ agentId: sessions.agentId, epicId: sessions.epicId })
      .from(sessions)
      .where(eq(sessions.id, id))
      .get();
  }

  private lookup(kind: Entity, id: string): string | null | undefined {
    const { profileProviderConfigs, reviewComments } = schema;
    switch (kind) {
      case 'session': {
        const session = this.sessionReferences(id);
        const projectId = this.ownerOf('agent', session?.agentId);
        if (session?.epicId && this.ownerOf('epic', session.epicId) !== projectId) denyWorkspace();
        return projectId;
      }
      case 'providerConfig':
        return this.ownerOf(
          'profile',
          this.db
            .select({ profileId: profileProviderConfigs.profileId })
            .from(profileProviderConfigs)
            .where(eq(profileProviderConfigs.id, id))
            .get()?.profileId,
        );
      case 'record':
      case 'comment': {
        const table = kind === 'record' ? schema.records : schema.epicComments;
        return this.ownerOf(
          'epic',
          this.db.select({ epicId: table.epicId }).from(table).where(eq(table.id, id)).get()
            ?.epicId,
        );
      }
      case 'reviewComment':
        return this.ownerOf(
          'review',
          this.db
            .select({ reviewId: reviewComments.reviewId })
            .from(reviewComments)
            .where(eq(reviewComments.id, id))
            .get()?.reviewId,
        );
      default: {
        const table = tables[kind];
        return this.db
          .select({ projectId: table.projectId })
          .from(table)
          .where(eq(table.id, id))
          .get()?.projectId;
      }
    }
  }
}
