import { DEFAULT_FEATURE_FLAGS } from '../../../../common/config/feature-flags';
import { DEFAULT_PROJECT_STATUSES } from '../../../../common/constants/project-statuses';
import type { FeatureFlagConfig } from '../../../../common/config/feature-flags';
import type {
  ProjectStorage,
  CreateProjectWithTemplateOptions,
  ListResult,
  ProjectListOptions,
  ProgressProjectList,
  ProgressProjectListOptions,
} from '../../interfaces/storage.interface';
import type { SynchronousTransactionCallback } from '../../db/transaction-runner';
import type { CreateProject, Project, UpdateProject } from '../../models/domain.models';
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  ConflictError,
  StorageError,
  NotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { removeRoutineAnswersSetting } from '../../../settings/local/delegates/operator-routine-answers.delegate';
import { removeProjectSlices } from '../../../settings/local/project-settings-slices';
import {
  dropProviderEnvKeysOfProject,
  isSqliteUniqueConstraint,
  normalizeListOptions,
} from '../helpers/storage-helpers';
import {
  integrationConnections,
  remoteProjectBindings,
  communitySkillSources,
  DEFAULT_PROJECT_WORKSPACE_ID,
  projects,
  sourceProjectEnabled,
  statuses,
} from '../../db/schema';
import { readAbandonedProjects } from '../helpers/host-abandoned-projects';
import { GUEST_SESSION_PREFIX } from '../helpers/guest-session';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('ProjectStorageDelegate');
type ProjectRow = typeof projects.$inferSelect;

/** The correlated form keeps every table on its primary key. */
const FOREIGN_IDS_SQL = `
  SELECT given.value AS id FROM json_each(@ids) AS given
  WHERE ${['agents', 'epics', 'statuses', 'teams', 'tracks', 'reviews', 'guests']
    .map((table) => {
      return `EXISTS (SELECT 1 FROM ${table} WHERE id = given.value AND project_id <> @projectId)`;
    })
    .join(' OR ')}
    OR EXISTS (
      SELECT 1 FROM sessions
      LEFT JOIN agents ON agents.id = sessions.agent_id
      LEFT JOIN epics ON epics.id = sessions.epic_id
      WHERE sessions.id = given.value
        AND COALESCE(agents.project_id, epics.project_id) <> @projectId
    )`;

export class ProjectStorageDelegate extends BaseStorageDelegate implements ProjectStorage {
  constructor(
    context: StorageDelegateContext,
    private readonly notifyDirectory: () => undefined,
    private readonly recordRelationsEndingWith: (epicIds: readonly string[]) => void,
  ) {
    super(context);
  }

  getFeatureFlags(): FeatureFlagConfig {
    return { ...DEFAULT_FEATURE_FLAGS };
  }

  private listSeedableSourceNamesForNewProject(): string[] {
    const communitySourceRows = this.db
      .select({ name: communitySkillSources.name })
      .from(communitySkillSources)
      .all();

    const sourceNames = communitySourceRows
      .map((row) => row.name.trim().toLowerCase())
      .filter((name) => name.length > 0);

    const sqlite = this.rawClient;
    if (sqlite && typeof sqlite.prepare === 'function') {
      try {
        const localRows = sqlite.prepare('SELECT name FROM local_skill_sources').all() as Array<{
          name: unknown;
        }>;
        for (const row of localRows) {
          if (typeof row.name !== 'string') {
            continue;
          }
          const normalized = row.name.trim().toLowerCase();
          if (normalized.length > 0) {
            sourceNames.push(normalized);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('no such table: local_skill_sources')) {
          throw new StorageError('Failed to list local skill sources for project source seeding.', {
            cause: message,
          });
        }
      }
    }

    return [...new Set(sourceNames)];
  }

  async createProject(data: CreateProject): Promise<Project> {
    const now = new Date().toISOString();
    const project = await this.txRunner.runImmediateQueued(() => {
      const project = this.buildProject(data, randomUUID(), now);
      const seedableSourceNames = this.listSeedableSourceNamesForNewProject();

      this.insertProjectSync(project);

      // Create default statuses atomically with project
      for (const status of DEFAULT_PROJECT_STATUSES) {
        this.db
          .insert(statuses)
          .values({
            id: randomUUID(),
            projectId: project.id,
            label: status.label,
            color: status.color,
            position: status.position,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      if (seedableSourceNames.length > 0) {
        this.db
          .insert(sourceProjectEnabled)
          .values(
            seedableSourceNames.map((sourceName) => ({
              id: randomUUID(),
              projectId: project.id,
              sourceName,
              enabled: true,
              createdAt: now,
            })),
          )
          .run();
      }

      return project;
    });

    logger.info({ projectId: project.id }, 'Created project with default statuses (transactional)');
    return project;
  }

  runInSyncTransaction<T>(fn: SynchronousTransactionCallback<T>): Promise<T> {
    return this.txRunner.runImmediateQueuedOrJoin(fn);
  }

  runInTransactionSavepoint<T>(fn: SynchronousTransactionCallback<T>): T {
    return this.txRunner.runInSavepoint(fn);
  }

  /**
   * Insert a project row + seed enabled skill sources without default statuses. The template
   * create core uses `createProjectShellInTransaction` inside `runInSyncTransaction`.
   */
  async createProjectShell(
    data: CreateProject,
    options?: CreateProjectWithTemplateOptions,
  ): Promise<Project> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.createProjectShellInTransaction(data, options),
    );
  }

  createProjectShellInTransaction(
    data: CreateProject,
    options?: CreateProjectWithTemplateOptions,
  ): Project {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();
    const providedProjectId = options?.projectId?.trim();

    const project = this.buildProject(data, providedProjectId || randomUUID(), now);
    const seedableSourceNames = this.listSeedableSourceNamesForNewProject();

    try {
      this.insertProjectSync(project);
    } catch (error) {
      // Preserve the create-core behavior: a client-supplied projectId colliding with an
      // existing row surfaces as a domain ConflictError (409), not a raw SQLite constraint
      // error. This insert only targets the projects table and `id` is the sole
      // caller-controlled unique/primary-key column, so any PK/UNIQUE violation here IS the
      // duplicate id — gate strictly on an explicitly-provided id. Match on the stable error
      // `code` (better-sqlite3's `message` getter is unreliable under load, and `projects.id`
      // is a PRIMARY KEY, whose violation code the message-based helper alone does not cover).
      const code = (error as { code?: unknown }).code;
      const isDuplicateId =
        code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
        code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        code === 'SQLITE_CONSTRAINT' ||
        isSqliteUniqueConstraint(error);
      if (providedProjectId && isDuplicateId) {
        throw new ConflictError(`Project ID "${providedProjectId}" already exists.`, {
          field: 'projectId',
          projectId: providedProjectId,
        });
      }
      throw error;
    }

    if (seedableSourceNames.length > 0) {
      this.db
        .insert(sourceProjectEnabled)
        .values(
          seedableSourceNames.map((sourceName) => ({
            id: randomUUID(),
            projectId: project.id,
            sourceName,
            enabled: true,
            createdAt: now,
          })),
        )
        .run();
    }

    return project;
  }

  async getProject(id: string): Promise<Project> {
    return this.getProjectSync(id);
  }

  async findProjectByPath(path: string): Promise<Project | null> {
    const { projects } = await import('../../db/schema');
    const { eq } = await import('drizzle-orm');
    const result = await this.db
      .select()
      .from(projects)
      .where(eq(projects.rootPath, path))
      .limit(1);
    if (!result[0]) return null;
    return this.mapProject(result[0]);
  }

  async getProjectByRootPath(rootPath: string): Promise<Project | null> {
    const { resolve } = await import('path');
    const { projects } = await import('../../db/schema');
    const { eq } = await import('drizzle-orm');

    const normalizedPath = resolve(rootPath);

    const rows = await this.db
      .select()
      .from(projects)
      .where(eq(projects.rootPath, normalizedPath))
      .limit(1);

    if (rows.length === 0) {
      return null;
    }

    return this.mapProject(rows[0]);
  }

  async findProjectContainingPath(absolutePath: string): Promise<Project | null> {
    const { resolve, sep } = await import('path');
    const { projects } = await import('../../db/schema');

    const normalizedPath = resolve(absolutePath);

    // Fetch all projects (handle pagination internally)
    const allProjects: Project[] = [];
    const pageSize = 100;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const rows = await this.db.select().from(projects).limit(pageSize).offset(offset);

      if (rows.length === 0) {
        hasMore = false;
      } else {
        for (const row of rows) {
          allProjects.push(this.mapProject(row));
        }
        offset += pageSize;
        if (rows.length < pageSize) {
          hasMore = false;
        }
      }
    }

    // Find the most specific match (longest rootPath that is a prefix of the given path)
    let bestMatch: Project | null = null;
    let longestRootPath = 0;

    for (const project of allProjects) {
      const projectRoot = resolve(project.rootPath);

      // Check if normalizedPath starts with projectRoot
      // Must be exact match or followed by path separator
      if (normalizedPath === projectRoot || normalizedPath.startsWith(projectRoot + sep)) {
        if (projectRoot.length > longestRootPath) {
          longestRootPath = projectRoot.length;
          bestMatch = project;
        }
      }
    }

    return bestMatch;
  }

  async listProjects(options: ProjectListOptions = {}): Promise<ListResult<Project>> {
    const { projects } = await import('../../db/schema');
    const { sql } = await import('drizzle-orm');
    const limit = options.limit || 100;
    const offset = options.offset || 0;

    const workspaceFilter = and(
      options.workspaceId ? eq(projects.workspaceId, options.workspaceId) : undefined,
      options.projectIds !== undefined
        ? inArray(
            projects.id,
            sql`(SELECT value FROM json_each(${JSON.stringify(options.projectIds)}))`,
          )
        : undefined,
    );
    const items = await this.db
      .select()
      .from(projects)
      .where(workspaceFilter)
      .limit(limit)
      .offset(offset);
    const countResult = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(projects)
      .where(workspaceFilter);
    const total = Number(countResult[0]?.count ?? 0);

    const mapped = items.map((row) => this.mapProject(row));

    return {
      items: mapped,
      total,
      limit,
      offset,
    };
  }

  async listProgressProjects(options: ProgressProjectListOptions): Promise<ProgressProjectList> {
    const { workspaceId } = options;
    const { limit, offset } = normalizeListOptions(options, { maxLimit: 100 });
    const safeOffset = Math.min(offset, Number.MAX_SAFE_INTEGER);
    // Only a claimed VM records abandoned projects, so on home this list is empty.
    const abandoned = readAbandonedProjects(this.rawClient);
    const filter = and(
      eq(projects.isTemplate, false),
      workspaceId ? eq(projects.workspaceId, workspaceId) : undefined,
      options.projectIds !== undefined
        ? inArray(
            projects.id,
            sql`(SELECT value FROM json_each(${JSON.stringify(options.projectIds)}))`,
          )
        : undefined,
      abandoned.length
        ? notInArray(projects.id, sql`(SELECT value FROM json_each(${JSON.stringify(abandoned)}))`)
        : undefined,
    );
    const ids = this.db
      .select({ id: projects.id })
      .from(projects)
      .where(filter)
      .orderBy(asc(projects.id))
      .all()
      .map(({ id }) => id);
    const roster = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
    const page = {
      total: ids.length,
      roster,
      limit: options.countOnly ? 0 : limit,
      offset: safeOffset,
    };
    const slice = ids.slice(safeOffset, safeOffset + page.limit);
    if (!slice.length) return { ...page, items: [] };
    const items = this.db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, slice))
      .orderBy(asc(projects.id))
      .all();
    return { ...page, items };
  }

  async isProjectAbandoned(projectId: string): Promise<boolean> {
    return readAbandonedProjects(this.rawClient).includes(projectId);
  }

  async listForeignIds(projectId: string, ids: readonly string[]): Promise<string[]> {
    const rows = this.rawClient
      .prepare(FOREIGN_IDS_SQL)
      .all({ projectId, ids: JSON.stringify(ids) }) as Array<{ id: string }>;
    return rows.map(({ id }) => id);
  }

  async getProjectsByIdPrefix(prefix: string): Promise<Project[]> {
    const normalizedPrefix = prefix.toLowerCase();

    // Project addresses are UUIDs (or UUID prefixes). Keep this read strict so
    // callers cannot turn an address into a wildcard or arbitrary substring
    // query. A full UUID naturally becomes an exact match through substr().
    if (!/^[a-f0-9-]{8,36}$/.test(normalizedPrefix)) {
      return [];
    }

    const { projects } = await import('../../db/schema');
    const { sql } = await import('drizzle-orm');
    const rows = await this.db
      .select()
      .from(projects)
      .where(
        sql`lower(substr(${projects.id}, 1, ${normalizedPrefix.length})) = ${normalizedPrefix}`,
      );

    return rows.map((row) => this.mapProject(row));
  }

  async getProjectWorkspaceSnapshot(projectId: string): Promise<Project[]> {
    // One scalar-subquery statement: if the owner row is missing, the subquery yields
    // NULL, the equality matches nothing, and the owner lookup below reports it.
    const rows = await this.db
      .select()
      .from(projects)
      .where(
        eq(
          projects.workspaceId,
          sql`(SELECT workspace_id FROM ${projects} WHERE ${projects.id} = ${projectId})`,
        ),
      )
      .orderBy(asc(projects.id));

    if (!rows.some((row) => row.id === projectId)) {
      throw new NotFoundError('Project', projectId);
    }

    return rows.map((row) => this.mapProject(row));
  }

  async updateProject(id: string, data: UpdateProject): Promise<Project> {
    return this.txRunner.runImmediateQueuedOrJoin(() => {
      const current = this.getProjectSync(id);
      const workspaceId =
        data.workspaceId === undefined ? undefined : this.resolveWorkspaceIdSync(data.workspaceId);
      if (workspaceId !== undefined && workspaceId !== current.workspaceId) {
        this.ensureWorkspaceMovePreservesRelationsSync(id, workspaceId);
        this.txRunner.afterCommit(this.notifyDirectory);
      }

      this.db
        .update(projects)
        .set({
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(data.rootPath !== undefined ? { rootPath: data.rootPath } : {}),
          ...(data.isTemplate !== undefined ? { isTemplate: data.isTemplate } : {}),
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(projects.id, id))
        .run();

      return this.getProjectSync(id);
    });
  }

  private getProjectSync(id: string): Project {
    const row = this.db.select().from(projects).where(eq(projects.id, id)).limit(1).get();
    if (!row) {
      throw new NotFoundError('Project', id);
    }
    return this.mapProject(row);
  }

  private buildProject(data: CreateProject, id: string, now: string): Project {
    return {
      id,
      ...data,
      workspaceId: this.resolveWorkspaceIdSync(data.workspaceId),
      isTemplate: data.isTemplate ?? false,
      createdAt: now,
      updatedAt: now,
    };
  }

  private insertProjectSync(project: Project): void {
    this.db.insert(projects).values(project).run();
    this.txRunner.afterCommit(this.notifyDirectory);
  }

  private mapProject(row: ProjectRow): Project {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      description: row.description ?? null,
      rootPath: row.rootPath,
      isTemplate: Boolean(row.isTemplate ?? false),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private resolveWorkspaceIdSync(requestedWorkspaceId: string | undefined): string {
    let workspaceId = DEFAULT_PROJECT_WORKSPACE_ID;
    if (requestedWorkspaceId !== undefined) {
      workspaceId = typeof requestedWorkspaceId === 'string' ? requestedWorkspaceId.trim() : '';
    }
    if (!workspaceId) {
      throw new ValidationError('workspaceId must be a non-empty string.');
    }

    const exists = this.rawClient
      .prepare('SELECT 1 FROM project_workspaces WHERE id = ?')
      .get(workspaceId);
    if (!exists) {
      throw new NotFoundError('Project workspace', workspaceId);
    }
    return workspaceId;
  }

  private ensureWorkspaceMovePreservesRelationsSync(
    projectId: string,
    targetWorkspaceId: string,
  ): void {
    const conflict = this.rawClient
      .prepare(
        `SELECT relation.id
         FROM epic_relations relation
         INNER JOIN epics left_epic ON left_epic.id = relation.left_epic_id
         INNER JOIN epics right_epic ON right_epic.id = relation.right_epic_id
         WHERE (left_epic.project_id = ? AND right_epic.project_id <> ?)
            OR (right_epic.project_id = ? AND left_epic.project_id <> ?)
         LIMIT 1`,
      )
      .get(projectId, projectId, projectId, projectId) as { id: string } | undefined;
    if (conflict) {
      throw new ConflictError(
        'Cannot move a project when the move would split a cross-project Epic relation.',
        {
          code: 'PROJECT_WORKSPACE_RELATION_CONFLICT',
          projectId,
          targetWorkspaceId,
          relationId: conflict.id,
        },
      );
    }
  }

  assertProjectDeletable(id: string): void {
    const projectConnection = this.db
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(eq(integrationConnections.projectId, id))
      .limit(1)
      .get();
    if (projectConnection) {
      throw new ConflictError('Cannot delete a project with an integration connection.', {
        code: 'PROJECT_HAS_INTEGRATION_CONNECTIONS',
        projectId: id,
      });
    }

    const projectBinding = this.db
      .select({ projectId: remoteProjectBindings.projectId })
      .from(remoteProjectBindings)
      .where(eq(remoteProjectBindings.projectId, id))
      .limit(1)
      .get();
    if (projectBinding) {
      throw new ConflictError('Cannot delete a project with a remote binding.', {
        code: 'PROJECT_HAS_REMOTE_BINDING',
        projectId: id,
      });
    }
  }

  async deleteProject(id: string): Promise<void> {
    const {
      projects,
      chatThreads,
      chatMessages,
      chatMembers,
      chatMessageTargets,
      chatMessageReads,
      chatThreadSessionInvites,
      chatActivities,
      sessions,
      transcripts,
      epicComments,
      records,
      recordTags,
      epicTags,
      epics,
      prompts,
      promptTags,
      agentProfilePrompts,
      agents,
      agentProfiles,
      tags,
      statuses,
      guests,
      teamMembers,
      teams,
    } = await import('../../db/schema');
    const { eq, inArray } = await import('drizzle-orm');

    await this.txRunner.runImmediateQueued(() => {
      this.assertProjectDeletable(id);

      // Manual cascade delete to handle foreign key constraints properly
      // Order matters: delete children before parents

      // Get all IDs we'll need for cascade deletion
      const projectEpics = this.db
        .select({ id: epics.id })
        .from(epics)
        .where(eq(epics.projectId, id))
        .all();
      const epicIds = projectEpics.map((e) => e.id);

      const projectChatThreads = this.db
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(eq(chatThreads.projectId, id))
        .all();
      const threadIds = projectChatThreads.map((t) => t.id);

      const projectMessages =
        threadIds.length > 0
          ? this.db
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(inArray(chatMessages.threadId, threadIds))
              .all()
          : [];
      const messageIds = projectMessages.map((m) => m.id);

      const projectAgents = this.db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.projectId, id))
        .all();
      const agentIds = projectAgents.map((a) => a.id);

      const projectPrompts = this.db
        .select({ id: prompts.id })
        .from(prompts)
        .where(eq(prompts.projectId, id))
        .all();
      const promptIds = projectPrompts.map((p) => p.id);

      const projectProfiles = this.db
        .select({ id: agentProfiles.id })
        .from(agentProfiles)
        .where(eq(agentProfiles.projectId, id))
        .all();
      const profileIds = projectProfiles.map((p) => p.id);

      const projectTags = this.db
        .select({ id: tags.id })
        .from(tags)
        .where(eq(tags.projectId, id))
        .all();
      const tagIds = projectTags.map((t) => t.id);

      const projectSessions =
        agentIds.length > 0
          ? this.db
              .select({ id: sessions.id })
              .from(sessions)
              .where(inArray(sessions.agentId, agentIds))
              .all()
          : [];
      const sessionIds = projectSessions.map((s) => s.id);

      // Delete in order: deepest children first

      // 1. Chat message-related records
      if (messageIds.length > 0) {
        this.db
          .delete(chatMessageReads)
          .where(inArray(chatMessageReads.messageId, messageIds))
          .run();
        this.db
          .delete(chatMessageTargets)
          .where(inArray(chatMessageTargets.messageId, messageIds))
          .run();
        this.db
          .delete(chatThreadSessionInvites)
          .where(inArray(chatThreadSessionInvites.inviteMessageId, messageIds))
          .run();
      }

      // 2. Chat activities, members, and other agent-related chat records
      if (agentIds.length > 0) {
        this.db.delete(chatMessageReads).where(inArray(chatMessageReads.agentId, agentIds)).run();
        this.db
          .delete(chatMessageTargets)
          .where(inArray(chatMessageTargets.agentId, agentIds))
          .run();
        this.db
          .delete(chatThreadSessionInvites)
          .where(inArray(chatThreadSessionInvites.agentId, agentIds))
          .run();
        this.db.delete(chatActivities).where(inArray(chatActivities.agentId, agentIds)).run();
        this.db.delete(chatMembers).where(inArray(chatMembers.agentId, agentIds)).run();
      }

      // 3. Chat messages
      if (messageIds.length > 0) {
        this.db.delete(chatMessages).where(inArray(chatMessages.threadId, threadIds)).run();
      }

      // 4. Chat threads
      if (threadIds.length > 0) {
        this.db.delete(chatThreads).where(inArray(chatThreads.id, threadIds)).run();
      }

      // 5. Session transcripts and sessions (sessions.agentId has onDelete: 'restrict')
      if (sessionIds.length > 0) {
        this.db.delete(transcripts).where(inArray(transcripts.sessionId, sessionIds)).run();
        this.db.delete(sessions).where(inArray(sessions.id, sessionIds)).run();
      }

      // 6. Epic-related records
      if (epicIds.length > 0) {
        this.db.delete(epicComments).where(inArray(epicComments.epicId, epicIds)).run();
        const projectRecords = this.db
          .select({ id: records.id })
          .from(records)
          .where(inArray(records.epicId, epicIds))
          .all();
        const recordIds = projectRecords.map((r) => r.id);
        if (recordIds.length > 0) {
          this.db.delete(recordTags).where(inArray(recordTags.recordId, recordIds)).run();
          this.db.delete(records).where(inArray(records.id, recordIds)).run();
        }
        this.db.delete(epicTags).where(inArray(epicTags.epicId, epicIds)).run();
      }

      // 7. Delete epics (must be before statuses)
      if (epicIds.length > 0) {
        this.recordRelationsEndingWith(epicIds);
        this.db.delete(epics).where(inArray(epics.id, epicIds)).run();
      }

      // 8. Prompt-related records
      if (promptIds.length > 0) {
        this.db.delete(promptTags).where(inArray(promptTags.promptId, promptIds)).run();
        this.db
          .delete(agentProfilePrompts)
          .where(inArray(agentProfilePrompts.promptId, promptIds))
          .run();
        this.db.delete(prompts).where(inArray(prompts.id, promptIds)).run();
      }

      // 9b. Teams — team_members then teams (must be BEFORE agents due to FK constraints)
      const projectTeams = this.db
        .select({ id: teams.id })
        .from(teams)
        .where(eq(teams.projectId, id))
        .all();
      const teamIds = projectTeams.map((t) => t.id);

      if (teamIds.length > 0) {
        this.db.delete(teamMembers).where(inArray(teamMembers.teamId, teamIds)).run();
        this.db.delete(teams).where(inArray(teams.id, teamIds)).run();
      }

      // 10. Agents (must be BEFORE agent profiles since agents.profileId references agentProfiles.id)
      if (agentIds.length > 0) {
        this.db.delete(agents).where(inArray(agents.id, agentIds)).run();
      }

      // 11. Agent profiles (also handles agentProfilePrompts if any remain)
      if (profileIds.length > 0) {
        this.db
          .delete(agentProfilePrompts)
          .where(inArray(agentProfilePrompts.profileId, profileIds))
          .run();
        this.db.delete(agentProfiles).where(inArray(agentProfiles.id, profileIds)).run();
      }

      // 12. Tags
      if (tagIds.length > 0) {
        this.db.delete(tags).where(inArray(tags.id, tagIds)).run();
      }

      // 13. Statuses (must be after epics)
      this.db.delete(statuses).where(eq(statuses.projectId, id)).run();

      // 14. Guests
      this.rawClient
        .prepare(
          'DELETE FROM settings WHERE key IN (SELECT ? || id FROM guests WHERE project_id = ?)',
        )
        .run(GUEST_SESSION_PREFIX, id);
      this.db.delete(guests).where(eq(guests.projectId, id)).run();

      // The project delete below cascades the provider_env_scopes rows; keys
      // losing their last row must lose their value too, or they go global.
      dropProviderEnvKeysOfProject(this.rawClient, id);

      // 15. Delete the project and its settings slices
      this.db.delete(projects).where(eq(projects.id, id)).run();
      removeProjectSlices(this.rawClient, id);
      removeRoutineAnswersSetting(this.rawClient, id);
      this.txRunner.afterCommit(this.notifyDirectory);
      this.txRunner.afterCommit(() => {
        this.journal.forget(id);
        return undefined;
      });
    });

    logger.info({ projectId: id }, 'Deleted project and all related records');
  }
}
