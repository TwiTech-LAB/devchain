import { randomUUID } from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, eq, sql, inArray } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  AgentDisabledError,
  ConflictError,
  NotFoundError,
  StorageError,
  TeamMemberCapReachedError,
} from '../../../common/errors/error-types';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { trackScopePredicate } from '../../storage/db/track-scope-predicate';
import {
  agents,
  teams,
  teamMembers,
  teamProfiles,
  teamProfileConfigs,
  agentProfiles,
  profileProviderConfigs,
} from '../../storage/db/schema';
import { recordProjectChange } from '../../storage/db/record-project-change';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import {
  TransactionRunner,
  type SynchronousTransactionCallback,
} from '../../storage/db/transaction-runner';
import { isSqliteUniqueConstraint } from '../../storage/local/helpers/storage-helpers';
import type { ListOptions, ListResult } from '../../storage/interfaces/storage.interface';
import type { TrackScope } from '../../storage/models/track-scope';
import type {
  Agent,
  Team,
  TeamMember,
  CreateTeam,
  UpdateTeam,
} from '../../storage/models/domain.models';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import {
  removeTeamFromProjectPresets,
  renameTeamInProjectPresets,
} from '../../settings/local/project-preset-references';

/** Member reads include disabled agents unless `excludeDisabledMembers` is set. */
export interface TeamMemberReadOptions {
  excludeDisabledMembers?: boolean;
}

export interface TeamsListOptions extends ListOptions, TeamMemberReadOptions {
  q?: string;
}

export interface TeamWithDetails extends Team {
  members: TeamMember[];
  profileIds: string[];
  profileConfigSelections: Array<{ profileId: string; configIds: string[] }>;
}

/** The filter for a member read joined to `agents`; `and()` ignores `undefined`. */
function enabledMembersOnly(options: TeamMemberReadOptions) {
  return options.excludeDisabledMembers ? eq(agents.disabled, false) : undefined;
}

// Creation order, not rowid order: a replica inserts a project's teams sorted by id, so a
// host's rowid order differs from home's, and the Chat sidebar renders teams in list order.
// Teams that share a created_at fall back to rowid, which at home is the order they were
// created in; `createTeam` keeps new teams from sharing one.
const TEAM_LIST_ORDER = [teams.createdAt, sql`${teams}.rowid`] as const;

@Injectable()
export class TeamsStore {
  private readonly txRunner: TransactionRunner;
  private readonly sqlite: ReturnType<typeof getRawSqliteClient>;

  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    @Optional() private readonly gate?: ProjectWriteGate,
    // Not @Optional: a module that does not import the shared journal must fail at start.
    private readonly journal: ProjectChangeJournal = new ProjectChangeJournal(),
  ) {
    const sqlite = getRawSqliteClient(this.db);
    if (!sqlite || typeof sqlite.exec !== 'function') {
      throw new StorageError('Unable to access underlying SQLite client for transaction control');
    }
    this.sqlite = sqlite;
    this.txRunner = new TransactionRunner(sqlite);
  }

  runTeamWrite<T>(write: SynchronousTransactionCallback<T>): Promise<T> {
    return this.txRunner.runImmediateQueuedOrJoin(write);
  }

  runTeamSavepoint<T>(write: SynchronousTransactionCallback<T>): T {
    return this.txRunner.runInSavepoint(write);
  }

  async createTeam(data: CreateTeam): Promise<Team> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createTeamInTransaction(data));
  }

  createTeamInTransaction(data: CreateTeam): Team {
    this.txRunner.assertActiveOwnership();
    this.gate?.assertWritable(data.projectId);
    const id = randomUUID();

    try {
      this.assertLeadEnabled(data.teamLeadAgentId);
      const now = this.nextTeamCreatedAt(data.projectId);
      this.db
        .insert(teams)
        .values({
          id,
          projectId: data.projectId,
          trackId: data.trackId ?? null,
          name: data.name,
          description: data.description ?? null,
          teamLeadAgentId: data.teamLeadAgentId ?? null,
          maxMembers: data.maxMembers ?? 5,
          maxConcurrentTasks: data.maxConcurrentTasks ?? data.maxMembers ?? 5,
          allowTeamLeadCreateAgents: data.allowTeamLeadCreateAgents ?? false,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      if (data.memberAgentIds.length > 0) {
        this.db
          .insert(teamMembers)
          .values(
            data.memberAgentIds.map((agentId) => ({
              teamId: id,
              agentId,
              createdAt: now,
            })),
          )
          .run();
      }

      if (data.profileIds && data.profileIds.length > 0) {
        this.db
          .insert(teamProfiles)
          .values(
            data.profileIds.map((profileId) => ({
              teamId: id,
              profileId,
              createdAt: now,
            })),
          )
          .run();
      }

      if (data.profileConfigSelections && data.profileConfigSelections.length > 0) {
        this.writeTeamProfileConfigs(id, data.profileConfigSelections);
      }

      this.recordTeamChange(
        { id, projectId: data.projectId, trackId: data.trackId ?? null },
        'created',
      );
      return {
        id,
        projectId: data.projectId,
        trackId: data.trackId ?? null,
        name: data.name,
        description: data.description ?? null,
        teamLeadAgentId: data.teamLeadAgentId ?? null,
        maxMembers: data.maxMembers ?? 5,
        maxConcurrentTasks: data.maxConcurrentTasks ?? data.maxMembers ?? 5,
        allowTeamLeadCreateAgents: data.allowTeamLeadCreateAgents ?? false,
        createdAt: now,
        updatedAt: now,
      };
    } catch (error) {
      if (isSqliteUniqueConstraint(error)) {
        const msg =
          'message' in (error as object) ? String((error as { message?: unknown }).message) : '';
        if (msg.includes('team_members')) {
          throw new StorageError(
            'Duplicate agent in team members',
            { field: 'memberAgentIds' },
            { cause: error },
          );
        }
        throw new ConflictError(
          `Team name "${data.name}" already exists in this project`,
          { field: 'name', projectId: data.projectId },
          { cause: error },
        );
      }

      throw error;
    }
  }

  async getTeam(id: string, options?: TeamMemberReadOptions): Promise<TeamWithDetails | null> {
    return this.getTeamSync(id, options);
  }

  getTeamSync(id: string, options: TeamMemberReadOptions = {}): TeamWithDetails | null {
    const row = this.db.select().from(teams).where(eq(teams.id, id)).get();
    if (!row) return null;

    const members = this.db
      .select({ teamMembers })
      .from(teamMembers)
      .innerJoin(agents, eq(agents.id, teamMembers.agentId))
      .where(and(eq(teamMembers.teamId, id), enabledMembersOnly(options)))
      .all();
    const profileRows = this.db
      .select()
      .from(teamProfiles)
      .where(eq(teamProfiles.teamId, id))
      .all();

    return {
      ...this.toTeam(row),
      members: members.map((row) => this.toTeamMember(row.teamMembers)),
      profileIds: profileRows.map((r) => r.profileId),
      profileConfigSelections: this.listProfileConfigSelectionsSync(id),
    };
  }

  async listTeams(
    projectId: string,
    scope: TrackScope,
    options: TeamsListOptions = {},
  ): Promise<ListResult<Team & { memberCount: number }>> {
    return this.listTeamsSync(projectId, scope, options);
  }

  listTeamsSync(
    projectId: string,
    scope: TrackScope,
    options: TeamsListOptions = {},
  ): ListResult<Team & { memberCount: number }> {
    const offset = options.offset || 0;

    const whereClause = and(
      eq(teams.projectId, projectId),
      trackScopePredicate(teams.trackId, scope),
      options.q ? sql`${teams.name} LIKE ${'%' + options.q + '%'} COLLATE NOCASE` : undefined,
    );

    const total =
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(teams)
        .where(whereClause)
        .get()?.count ?? 0;
    const limit = options.limit || (scope === 'all' ? total : 100);

    const rows = this.db
      .select()
      .from(teams)
      .where(whereClause)
      .orderBy(...TEAM_LIST_ORDER)
      .limit(limit)
      .offset(offset)
      .all();

    // Get member counts for all returned teams
    const teamIds = rows.map((r) => r.id);
    const memberCounts: Record<string, number> = {};

    if (teamIds.length > 0) {
      const counts = this.db
        .select({
          teamId: teamMembers.teamId,
          count: sql<number>`count(*)`,
        })
        .from(teamMembers)
        .innerJoin(agents, eq(agents.id, teamMembers.agentId))
        .where(and(inArray(teamMembers.teamId, teamIds), enabledMembersOnly(options)))
        .groupBy(teamMembers.teamId)
        .all();

      for (const c of counts) {
        memberCounts[c.teamId] = Number(c.count);
      }
    }

    return {
      items: rows.map((row) => ({
        ...this.toTeam(row),
        memberCount: memberCounts[row.id] ?? 0,
      })),
      total,
      limit,
      offset,
    };
  }

  /**
   * Batched read for mobile team grouping: returns every team in a project
   * (in `listTeams` order, matching the web sidebar) together with
   * its member agent IDs, resolved via a SINGLE `teamMembers` query keyed by the
   * project's teamIds (`inArray(teamMembers.teamId, teamIds)`) instead of a
   * per-team `getTeam()` (avoids N+1).
   *
   * Member order within a team relies on SQLite's natural rowid/insertion order
   * — the SAME order `getTeam` returns (both scan `teamMembers` with no ORDER BY
   * on the teamId predicate), so this stays consistent with the canonical
   * member ordering. Empty teams are included (memberAgentIds: []); the caller
   * decides whether to omit them.
   */
  async listTeamsWithMembers(
    projectId: string,
    scope: TrackScope,
    options: TeamMemberReadOptions = {},
  ): Promise<Array<{ team: Team; memberAgentIds: string[] }>> {
    const teamRows = await this.db
      .select()
      .from(teams)
      .where(and(eq(teams.projectId, projectId), trackScopePredicate(teams.trackId, scope)))
      .orderBy(...TEAM_LIST_ORDER);
    const teamIds = teamRows.map((row) => row.id);
    if (teamIds.length === 0) return [];

    const memberRows = await this.db
      .select({ teamId: teamMembers.teamId, agentId: teamMembers.agentId })
      .from(teamMembers)
      .innerJoin(agents, eq(agents.id, teamMembers.agentId))
      .where(and(inArray(teamMembers.teamId, teamIds), enabledMembersOnly(options)));

    const membersByTeam = new Map<string, string[]>();
    for (const row of memberRows) {
      const list = membersByTeam.get(row.teamId);
      if (list) list.push(row.agentId);
      else membersByTeam.set(row.teamId, [row.agentId]);
    }

    return teamRows.map((row) => ({
      team: this.toTeam(row),
      memberAgentIds: membersByTeam.get(row.id) ?? [],
    }));
  }

  async findTeamByExactName(
    projectId: string,
    name: string,
    scope: TrackScope,
  ): Promise<Team | null> {
    const [row, duplicate] = await this.db
      .select()
      .from(teams)
      .where(
        and(
          eq(teams.projectId, projectId),
          trackScopePredicate(teams.trackId, scope),
          sql`${teams.name} = ${name} COLLATE NOCASE`,
        ),
      )
      .limit(2);

    if (duplicate)
      throw new ConflictError(`Team "${name}" matches multiple tracks`, { code: 'AMBIGUOUS_TEAM' });
    return row ? this.toTeam(row) : null;
  }

  /** Runs inside the team write transaction, so a Disable cannot commit between check and write. */
  private assertLeadEnabled(teamLeadAgentId: string | null | undefined): void {
    if (!teamLeadAgentId) return;
    const lead = this.db
      .select({ name: agents.name, disabled: agents.disabled })
      .from(agents)
      .where(eq(agents.id, teamLeadAgentId))
      .get();
    if (lead?.disabled) {
      throw new AgentDisabledError({ id: teamLeadAgentId, name: lead.name });
    }
  }

  async updateTeam(id: string, data: UpdateTeam): Promise<Team> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.updateTeamInTransaction(id, data));
  }

  updateTeamInTransaction(id: string, data: UpdateTeam): Team {
    this.txRunner.assertActiveOwnership();
    try {
      const current = this.db.select().from(teams).where(eq(teams.id, id)).get();
      if (!current) throw new NotFoundError('Team', id);
      this.gate?.assertWritable(current.projectId);

      const now = new Date().toISOString();
      this.assertLeadEnabled(data.teamLeadAgentId);
      const updateSet: Record<string, unknown> = { updatedAt: now };
      if (data.name !== undefined) updateSet.name = data.name;
      if (data.description !== undefined) updateSet.description = data.description;
      if (data.teamLeadAgentId !== undefined) updateSet.teamLeadAgentId = data.teamLeadAgentId;
      if (data.maxMembers !== undefined) updateSet.maxMembers = data.maxMembers;
      if (data.maxConcurrentTasks !== undefined)
        updateSet.maxConcurrentTasks = data.maxConcurrentTasks;
      if (data.allowTeamLeadCreateAgents !== undefined)
        updateSet.allowTeamLeadCreateAgents = data.allowTeamLeadCreateAgents;

      const updated = this.db
        .update(teams)
        .set(updateSet)
        .where(eq(teams.id, id))
        .returning()
        .get();

      if (!updated) {
        throw new NotFoundError('Team', id);
      }

      if (data.memberAgentIds !== undefined) {
        const previousMembers = this.db
          .select({ agentId: teamMembers.agentId, projectId: agents.projectId })
          .from(teamMembers)
          .innerJoin(agents, eq(agents.id, teamMembers.agentId))
          .where(eq(teamMembers.teamId, id))
          .all();
        this.db.delete(teamMembers).where(eq(teamMembers.teamId, id)).run();

        if (data.memberAgentIds.length > 0) {
          this.db
            .insert(teamMembers)
            .values(
              data.memberAgentIds.map((agentId) => ({
                teamId: id,
                agentId,
                createdAt: now,
              })),
            )
            .run();
        }
        this.recordMembership(current, previousMembers, data.memberAgentIds);
      }

      if (data.profileIds !== undefined) {
        const existingRows = this.db
          .select({ profileId: teamProfiles.profileId })
          .from(teamProfiles)
          .where(eq(teamProfiles.teamId, id))
          .all();
        const existingSet = new Set(existingRows.map((r) => r.profileId));
        const nextSet = new Set(data.profileIds);

        const toRemove = [...existingSet].filter((pid) => !nextSet.has(pid));
        const toAdd = [...nextSet].filter((pid) => !existingSet.has(pid));

        if (toRemove.length > 0) {
          this.db
            .delete(teamProfiles)
            .where(and(eq(teamProfiles.teamId, id), inArray(teamProfiles.profileId, toRemove)))
            .run();
        }
        if (toAdd.length > 0) {
          this.db
            .insert(teamProfiles)
            .values(
              toAdd.map((profileId) => ({
                teamId: id,
                profileId,
                createdAt: now,
              })),
            )
            .run();
        }
      }

      if (data.profileConfigSelections !== undefined) {
        this.writeTeamProfileConfigs(id, data.profileConfigSelections);
      }

      if (current.trackId === null && current.name !== updated.name) {
        renameTeamInProjectPresets(this.sqlite, current.projectId, current.name, updated.name);
      }
      return this.toTeam(updated);
    } catch (error) {
      if (error instanceof NotFoundError) throw error;

      if (isSqliteUniqueConstraint(error)) {
        const msg =
          'message' in (error as object) ? String((error as { message?: unknown }).message) : '';
        if (msg.includes('team_members')) {
          throw new StorageError(
            'Duplicate agent in team members',
            { field: 'memberAgentIds' },
            { cause: error },
          );
        }
        throw new ConflictError(
          `Team name "${data.name ?? '(unchanged)'}" already exists in this project`,
          { field: 'name' },
          { cause: error },
        );
      }

      throw error;
    }
  }

  async deleteTeam(id: string): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() => {
      const current = this.db.select().from(teams).where(eq(teams.id, id)).get();
      if (!current) return;
      this.gate?.assertWritable(current.projectId);

      const result = this.db.delete(teams).where(eq(teams.id, id)).run();
      if (result.changes === 0) return;
      this.recordTeamChange(current, 'deleted');
      if (current.trackId === null) {
        removeTeamFromProjectPresets(this.sqlite, current.projectId, current.name);
      }
    });
  }

  async listTeamsByAgent(agentId: string): Promise<Team[]> {
    return this.listTeamsByAgentSync(agentId);
  }

  listTeamsByAgentSync(agentId: string): Team[] {
    const rows = this.db
      .select({ team: teams })
      .from(teams)
      .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
      .innerJoin(
        agents,
        and(
          eq(agents.id, teamMembers.agentId),
          eq(agents.projectId, teams.projectId),
          sql`${agents.trackId} IS ${teams.trackId}`,
        ),
      )
      .where(eq(teamMembers.agentId, agentId))
      .all();
    return rows.map(({ team }) => this.toTeam(team));
  }

  async deleteTeamsByProject(projectId: string): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.deleteTeamsByProjectInTransaction(projectId),
    );
  }

  deleteTeamsByProjectInTransaction(projectId: string): void {
    this.txRunner.assertActiveOwnership();
    this.gate?.assertWritable(projectId);
    const projectTeams = this.db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.projectId, projectId))
      .all();

    this.deleteTeamRows(projectTeams.map((team) => team.id));
  }

  async deleteTeamsByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deleteTeamsByIdsInTransaction(ids));
  }

  deleteTeamsByIdsInTransaction(ids: string[]): void {
    this.txRunner.assertActiveOwnership();
    for (const id of ids) this.assertTeamWritable(id);
    this.deleteTeamRows(ids);
  }

  private deleteTeamRows(ids: string[]): void {
    if (ids.length === 0) return;
    this.db.delete(teamProfileConfigs).where(inArray(teamProfileConfigs.teamId, ids)).run();
    this.db.delete(teamProfiles).where(inArray(teamProfiles.teamId, ids)).run();
    this.db.delete(teamMembers).where(inArray(teamMembers.teamId, ids)).run();
    const deleted = this.db.delete(teams).where(inArray(teams.id, ids)).returning().all();
    for (const team of deleted) this.recordTeamChange(team, 'deleted');
  }

  private recordMembership(
    team: typeof teams.$inferSelect,
    previous: Array<{ agentId: string; projectId: string }>,
    next: string[],
  ): void {
    const previousIds = new Set(previous.map((member) => member.agentId));
    for (const agentId of next) {
      if (!previousIds.has(agentId)) this.recordTeamChange(team, 'member_added', agentId);
    }
    for (const { agentId, projectId } of previous) {
      if (next.includes(agentId)) continue;
      // Old data can hold a member of another project, whose ID this project may not see.
      const visibleId = projectId === team.projectId ? agentId : undefined;
      this.recordTeamChange(team, 'member_removed', visibleId);
    }
  }

  private recordTeamChange(
    { id, projectId, trackId }: Pick<typeof teams.$inferSelect, 'id' | 'projectId' | 'trackId'>,
    code: 'created' | 'deleted' | 'member_added' | 'member_removed',
    agentId?: string,
  ): void {
    recordProjectChange(
      this.txRunner,
      this.journal,
      projectId,
      { kind: 'team', code, ref: id, trackId, ...(agentId && { related: { agentId } }) },
      this.sqlite,
    );
  }

  async getTeamLeadTeams(agentId: string): Promise<Team[]> {
    const rows = await this.db
      .select({ team: teams })
      .from(teams)
      .innerJoin(
        agents,
        and(
          eq(agents.id, teams.teamLeadAgentId),
          eq(agents.projectId, teams.projectId),
          sql`${agents.trackId} IS ${teams.trackId}`,
        ),
      )
      .where(eq(teams.teamLeadAgentId, agentId));
    return rows.map(({ team }) => this.toTeam(team));
  }

  async listProfilesForTeam(teamId: string): Promise<string[]> {
    const rows = await this.db
      .select({ profileId: teamProfiles.profileId })
      .from(teamProfiles)
      .where(eq(teamProfiles.teamId, teamId));
    return rows.map((r) => r.profileId);
  }

  /**
   * Profile ids in `projectId` that are NOT linked to ANY of the project's teams — the
   * "standalone" set the mobile create-agent modal shows when no team is selected. Single
   * query, mirroring the `NOT EXISTS` pattern in {@link listConfigsForTeam}. The subquery is
   * scoped to teams in the same project so a (theoretical) cross-project link never hides a
   * profile from its own project's standalone list.
   */
  async listProfilesNotLinkedToAnyTeam(projectId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: agentProfiles.id })
      .from(agentProfiles)
      .where(
        and(
          eq(agentProfiles.projectId, projectId),
          sql`NOT EXISTS (
            SELECT 1 FROM team_profiles tp
            INNER JOIN teams t ON t.id = tp.team_id
            WHERE tp.profile_id = ${agentProfiles.id}
              AND t.project_id = ${projectId}
              AND t.track_id IS NULL
          )`,
        ),
      );
    return rows.map((r) => r.id);
  }

  async listConfigsForTeam(teamId: string): Promise<
    Array<{
      id: string;
      profileId: string;
      providerId: string;
      name: string;
      description: string | null;
      options: string | null;
      env: string | null;
      position: number;
    }>
  > {
    const rows = await this.db
      .select({
        id: profileProviderConfigs.id,
        profileId: profileProviderConfigs.profileId,
        providerId: profileProviderConfigs.providerId,
        name: profileProviderConfigs.name,
        description: profileProviderConfigs.description,
        options: profileProviderConfigs.options,
        env: profileProviderConfigs.env,
        position: profileProviderConfigs.position,
      })
      .from(teamProfiles)
      .innerJoin(agentProfiles, eq(teamProfiles.profileId, agentProfiles.id))
      .innerJoin(profileProviderConfigs, eq(profileProviderConfigs.profileId, agentProfiles.id))
      .innerJoin(teams, eq(teamProfiles.teamId, teams.id))
      .where(
        and(
          eq(teamProfiles.teamId, teamId),
          eq(agentProfiles.projectId, teams.projectId),
          sql`(
            NOT EXISTS (
              SELECT 1 FROM team_profile_configs tpc
              WHERE tpc.team_id = ${teamProfiles.teamId}
                AND tpc.profile_id = ${teamProfiles.profileId}
            )
            OR EXISTS (
              SELECT 1 FROM team_profile_configs tpc
              WHERE tpc.team_id = ${teamProfiles.teamId}
                AND tpc.profile_id = ${teamProfiles.profileId}
                AND tpc.provider_config_id = ${profileProviderConfigs.id}
            )
          )`,
        ),
      );
    return rows;
  }

  async createTeamAgentAtomicCapped(opts: {
    teamId: string;
    maxMembers: number;
    teamLeadAgentId: string | null;
    createAgentFn: (trackId: string | null) => Agent;
  }): Promise<Agent> {
    return this.txRunner.runImmediateQueued(() => {
      this.assertTeamWritable(opts.teamId);
      const team = this.db
        .select({ id: teams.id, projectId: teams.projectId, trackId: teams.trackId })
        .from(teams)
        .where(eq(teams.id, opts.teamId))
        .get();
      if (!team) throw new NotFoundError('Team', opts.teamId);
      // Name conflicts take precedence over the cap. The outer transaction rolls back either failure.
      const agent = opts.createAgentFn(team.trackId);
      const countResult = this.sqlite
        .prepare(
          `SELECT COUNT(*) as cnt FROM team_members
           WHERE team_id = ?
             AND (? IS NULL OR agent_id <> ?)`,
        )
        .get(opts.teamId, opts.teamLeadAgentId, opts.teamLeadAgentId) as { cnt: number };

      if (countResult.cnt >= opts.maxMembers) {
        throw new TeamMemberCapReachedError(opts.maxMembers, countResult.cnt);
      }

      const now = new Date().toISOString();
      this.db
        .insert(teamMembers)
        .values({
          teamId: opts.teamId,
          agentId: agent.id,
          createdAt: now,
        })
        .run();
      this.recordTeamChange(team, 'member_added', agent.id);

      return agent;
    });
  }

  /** Open sub-epics of a disabled agent do not use a concurrency slot. */
  async countBusyTeamMembers(teamId: string, teamLeadAgentId: string | null): Promise<number> {
    const result = this.sqlite
      .prepare(
        `SELECT COUNT(DISTINCT e.agent_id) as cnt
         FROM epics e
         JOIN statuses s ON e.status_id = s.id
         JOIN team_members tm ON tm.agent_id = e.agent_id
         JOIN agents a ON a.id = e.agent_id
         WHERE tm.team_id = ?
           AND a.disabled = 0
           AND e.parent_id IS NOT NULL
           AND lower(s.label) <> 'done'
           AND (? IS NULL OR e.agent_id <> ?)`,
      )
      .get(teamId, teamLeadAgentId, teamLeadAgentId) as { cnt: number };
    return result.cnt;
  }

  async replaceTeamProfileConfigs(
    teamId: string,
    selections: Array<{ profileId: string; configIds: string[] }>,
  ): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() => {
      this.assertTeamWritable(teamId);
      this.writeTeamProfileConfigs(teamId, selections);
    });
  }

  async listProfileConfigSelections(
    teamId: string,
  ): Promise<Array<{ profileId: string; configIds: string[] }>> {
    return this.listProfileConfigSelectionsSync(teamId);
  }

  private listProfileConfigSelectionsSync(
    teamId: string,
  ): Array<{ profileId: string; configIds: string[] }> {
    const rows = this.db
      .select({
        profileId: teamProfileConfigs.profileId,
        providerConfigId: teamProfileConfigs.providerConfigId,
      })
      .from(teamProfileConfigs)
      .where(eq(teamProfileConfigs.teamId, teamId))
      .all();

    const map = new Map<string, string[]>();
    for (const row of rows) {
      const existing = map.get(row.profileId) ?? [];
      existing.push(row.providerConfigId);
      map.set(row.profileId, existing);
    }

    return Array.from(map.entries()).map(([profileId, configIds]) => ({ profileId, configIds }));
  }

  /**
   * The current time, or 1 ms after the project's newest team when that is not earlier. A
   * template import creates its teams one after another, and on a fast PC they can get the
   * same millisecond; TEAM_LIST_ORDER then could not show them in template order on a host.
   */
  private nextTeamCreatedAt(projectId: string): string {
    const now = new Date();
    const row = this.db
      .select({ newest: sql<string | null>`max(${teams.createdAt})` })
      .from(teams)
      .where(eq(teams.projectId, projectId))
      .get();
    const newest = row?.newest ? Date.parse(row.newest) : Number.NaN;
    if (Number.isNaN(newest) || newest < now.getTime()) return now.toISOString();
    return new Date(newest + 1).toISOString();
  }

  private writeTeamProfileConfigs(
    teamId: string,
    selections: Array<{ profileId: string; configIds: string[] }>,
  ): void {
    this.db.delete(teamProfileConfigs).where(eq(teamProfileConfigs.teamId, teamId)).run();

    const rows: Array<{
      teamId: string;
      profileId: string;
      providerConfigId: string;
      createdAt: string;
    }> = [];
    const now = new Date().toISOString();
    for (const sel of selections) {
      if (sel.configIds.length === 0) continue;
      for (const configId of sel.configIds) {
        rows.push({ teamId, profileId: sel.profileId, providerConfigId: configId, createdAt: now });
      }
    }

    if (rows.length > 0) {
      this.db.insert(teamProfileConfigs).values(rows).run();
    }
  }

  private assertTeamWritable(id: string): void {
    if (!this.gate) return;
    const row = this.sqlite.prepare('SELECT project_id FROM teams WHERE id = ?').get(id) as
      | { project_id: string }
      | undefined;
    this.gate.assertWritable(row?.project_id);
  }

  private toTeam = (row: typeof teams.$inferSelect): Team => ({
    id: row.id,
    projectId: row.projectId,
    trackId: row.trackId,
    name: row.name,
    description: row.description,
    teamLeadAgentId: row.teamLeadAgentId,
    maxMembers: row.maxMembers,
    maxConcurrentTasks: row.maxConcurrentTasks,
    allowTeamLeadCreateAgents: row.allowTeamLeadCreateAgents,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  private toTeamMember = (row: typeof teamMembers.$inferSelect): TeamMember => ({
    teamId: row.teamId,
    agentId: row.agentId,
    createdAt: row.createdAt,
  });
}
