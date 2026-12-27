import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type {
  CreateIfMissingInput,
  CreateIfMissingResult,
  ProfileProviderConfigStorage,
} from '../../interfaces/storage.interface';
import {
  type CreateProfileProviderConfig,
  type ProfileProviderConfig,
  type UpdateProfileProviderConfig,
} from '../../models/domain.models';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { isSqliteUniqueConstraint, parseProviderConfigEnv } from '../helpers/storage-helpers';
import { planProviderConfigPresetRename } from '../../../settings/local/project-preset-references';
import { agentProfiles, agents, profileProviderConfigs, providers, tracks } from '../../db/schema';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('ProfileProviderConfigStorageDelegate');

export class ProfileProviderConfigStorageDelegate
  extends BaseStorageDelegate
  implements ProfileProviderConfigStorage
{
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async createProfileProviderConfig(
    data: CreateProfileProviderConfig,
  ): Promise<ProfileProviderConfig> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.createProfileProviderConfigInTransaction(data),
    );
  }

  createProfileProviderConfigInTransaction(
    data: CreateProfileProviderConfig,
  ): ProfileProviderConfig {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();

    // Calculate next position if not provided
    let position = data.position;
    if (position === undefined) {
      const maxResult = this.db
        .select({ maxPos: sql<number>`COALESCE(MAX(${profileProviderConfigs.position}), -1)` })
        .from(profileProviderConfigs)
        .where(eq(profileProviderConfigs.profileId, data.profileId))
        .get();
      position = (maxResult?.maxPos ?? -1) + 1;
    }

    const config: ProfileProviderConfig = {
      id: randomUUID(),
      profileId: data.profileId,
      providerId: data.providerId,
      name: data.name,
      description: data.description ?? null,
      options: data.options ?? null,
      env: data.env ?? null,
      model: data.model ?? null,
      effort: data.effort ?? null,
      position,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .insert(profileProviderConfigs)
      .values({
        id: config.id,
        profileId: config.profileId,
        providerId: config.providerId,
        name: config.name,
        description: config.description,
        options: config.options,
        env: config.env ? JSON.stringify(config.env) : null,
        model: config.model,
        effort: config.effort,
        position: config.position,
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
      })
      .run();

    logger.info(
      { configId: config.id, profileId: config.profileId, position },
      'Created profile provider config',
    );
    return config;
  }

  async createIfMissing(input: CreateIfMissingInput): Promise<CreateIfMissingResult> {
    const { randomUUID } = await import('crypto');
    const { profileProviderConfigs } = await import('../../db/schema');
    const { eq, and, sql } = await import('drizzle-orm');

    return this.txRunner.runImmediateQueued(() => {
      const existing = this.db
        .select()
        .from(profileProviderConfigs)
        .where(
          and(
            eq(profileProviderConfigs.profileId, input.profileId),
            eq(profileProviderConfigs.name, input.name),
          ),
        )
        .limit(1)
        .get();

      if (existing) {
        return {
          inserted: false,
          reason:
            existing.providerId === input.providerId
              ? 'name_exists_same_provider'
              : 'name_exists_other_provider',
          existingRow: this.mapConfigRow(existing),
        };
      }

      const maxResult = this.db
        .select({ maxPos: sql<number>`COALESCE(MAX(${profileProviderConfigs.position}), -1)` })
        .from(profileProviderConfigs)
        .where(eq(profileProviderConfigs.profileId, input.profileId))
        .get();
      const nextPosition = (maxResult?.maxPos ?? -1) + 1;

      const now = new Date().toISOString();
      const id = randomUUID();

      try {
        // A caught constraint error can leave partial statement effects under SQLite's FAIL policy.
        this.txRunner.runInSavepoint(() =>
          this.db
            .insert(profileProviderConfigs)
            .values({
              id,
              profileId: input.profileId,
              providerId: input.providerId,
              name: input.name,
              description: input.description ?? null,
              options: input.options ?? null,
              env: input.env ? JSON.stringify(input.env) : null,
              model: input.model ?? null,
              effort: input.effort ?? null,
              position: nextPosition,
              createdAt: now,
              updatedAt: now,
            })
            .run(),
        );

        logger.info(
          { configId: id, profileId: input.profileId, position: nextPosition },
          'Created profile provider config (createIfMissing)',
        );
        return { inserted: true };
      } catch (insertError) {
        if (!isSqliteUniqueConstraint(insertError)) {
          throw insertError;
        }

        const nameConflict = this.db
          .select()
          .from(profileProviderConfigs)
          .where(
            and(
              eq(profileProviderConfigs.profileId, input.profileId),
              eq(profileProviderConfigs.name, input.name),
            ),
          )
          .limit(1)
          .get();

        if (nameConflict) {
          return {
            inserted: false,
            reason:
              nameConflict.providerId === input.providerId
                ? 'name_exists_same_provider'
                : 'name_exists_other_provider',
            existingRow: this.mapConfigRow(nameConflict),
          };
        }

        const posConflict = this.db
          .select()
          .from(profileProviderConfigs)
          .where(
            and(
              eq(profileProviderConfigs.profileId, input.profileId),
              eq(profileProviderConfigs.position, nextPosition),
            ),
          )
          .limit(1)
          .get();

        if (posConflict) {
          return { inserted: false, reason: 'position_conflict' };
        }

        return { inserted: false, reason: 'unknown_constraint' };
      }
    });
  }

  async getProfileProviderConfig(id: string): Promise<ProfileProviderConfig> {
    return this.getProfileProviderConfigSync(id);
  }

  getProfileProviderConfigSync(id: string): ProfileProviderConfig {
    const row = this.db
      .select()
      .from(profileProviderConfigs)
      .where(eq(profileProviderConfigs.id, id))
      .limit(1)
      .get();

    if (!row) {
      throw new NotFoundError('ProfileProviderConfig', id);
    }

    return this.mapConfigRow(row);
  }

  private mapConfigRow(row: typeof profileProviderConfigs.$inferSelect): ProfileProviderConfig {
    return {
      id: row.id,
      profileId: row.profileId,
      providerId: row.providerId,
      name: row.name,
      description: row.description,
      options: row.options,
      env: parseProviderConfigEnv(row.env, row.id, row.profileId),
      model: row.model ?? null,
      effort: row.effort ?? null,
      position: row.position,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listProfileProviderConfigsByProfile(profileId: string): Promise<ProfileProviderConfig[]> {
    return this.listProfileProviderConfigsByProfileSync(profileId);
  }

  listProfileProviderConfigsByProfileSync(profileId: string): ProfileProviderConfig[] {
    const results = this.db
      .select({
        config: profileProviderConfigs,
        providerName: providers.name,
      })
      .from(profileProviderConfigs)
      .leftJoin(providers, eq(profileProviderConfigs.providerId, providers.id))
      .where(eq(profileProviderConfigs.profileId, profileId))
      .orderBy(asc(profileProviderConfigs.position), asc(profileProviderConfigs.id))
      .all();

    return results.map((row) => ({
      ...this.mapConfigRow(row.config),
      providerName: row.providerName ?? row.config.providerId,
    }));
  }

  async listProfileProviderConfigsByIds(ids: string[]): Promise<ProfileProviderConfig[]> {
    return this.listProfileProviderConfigsByIdsSync(ids);
  }

  listProfileProviderConfigsByIdsSync(ids: string[]): ProfileProviderConfig[] {
    if (ids.length === 0) {
      return [];
    }

    const results = this.db
      .select()
      .from(profileProviderConfigs)
      .where(inArray(profileProviderConfigs.id, ids))
      .all();

    return results.map((row) => this.mapConfigRow(row));
  }

  async listAllProfileProviderConfigs(): Promise<ProfileProviderConfig[]> {
    const { profileProviderConfigs } = await import('../../db/schema');

    const results = await this.db.select().from(profileProviderConfigs);

    return results.map((row) => ({
      id: row.id,
      profileId: row.profileId,
      providerId: row.providerId,
      name: row.name,
      description: row.description,
      options: row.options,
      env: parseProviderConfigEnv(row.env, row.id, row.profileId),
      model: row.model ?? null,
      effort: row.effort ?? null,
      position: row.position,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async updateProfileProviderConfig(
    id: string,
    data: UpdateProfileProviderConfig,
  ): Promise<ProfileProviderConfig> {
    const updated = await this.txRunner.runImmediateQueuedOrJoin(() => {
      const current = this.db
        .select({
          config: profileProviderConfigs,
          projectId: agentProfiles.projectId,
          profileName: agentProfiles.name,
        })
        .from(profileProviderConfigs)
        .leftJoin(agentProfiles, eq(agentProfiles.id, profileProviderConfigs.profileId))
        .where(eq(profileProviderConfigs.id, id))
        .get();
      if (!current) throw new NotFoundError('ProfileProviderConfig', id);
      this.writeGate?.assertWritable(current.projectId);

      const newName = data.name?.trim();
      if (newName === '') {
        throw new ValidationError('New provider config name cannot be empty or whitespace only', {
          configId: id,
          profileId: current.config.profileId,
        });
      }

      if (data.providerId !== undefined && data.providerId !== current.config.providerId) {
        this.assertNoValueOfOldProvider(current.config, data);
      }

      const plan =
        newName !== undefined && newName !== current.config.name.trim()
          ? this.planPresetConfigRename(current, newName)
          : undefined;
      for (const projectId of plan?.projectIds ?? []) {
        if (projectId !== current.projectId) this.writeGate?.assertWritable(projectId);
      }

      const { env, ...fields } = data;
      const updated = this.db
        .update(profileProviderConfigs)
        .set({
          ...fields,
          ...(env !== undefined && { env: env ? JSON.stringify(env) : null }),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(profileProviderConfigs.id, id))
        .returning()
        .get();
      if (!updated) throw new NotFoundError('ProfileProviderConfig', id);

      plan?.apply();
      return this.mapConfigRow(updated);
    });

    logger.info({ configId: id }, 'Updated profile provider config');
    return updated;
  }

  /**
   * A stored model or effort belongs to one provider. The launch passes it on without a check, so
   * the config and its agents must not keep one when the provider changes.
   */
  private assertNoValueOfOldProvider(
    config: typeof profileProviderConfigs.$inferSelect,
    data: UpdateProfileProviderConfig,
  ): void {
    const fields = (['model', 'effort'] as const).filter(
      (field) => config[field] !== null && data[field] === undefined,
    );
    const overriding = this.db
      .select({
        id: agents.id,
        name: agents.name,
        trackId: agents.trackId,
        trackName: tracks.name,
      })
      .from(agents)
      .leftJoin(tracks, eq(tracks.id, agents.trackId))
      .where(
        and(
          eq(agents.providerConfigId, config.id),
          or(isNotNull(agents.modelOverride), isNotNull(agents.effortOverride)),
        ),
      )
      .orderBy(asc(agents.name), asc(tracks.name))
      .all();
    if (!fields.length && !overriding.length) return;

    const steps: string[] = [];
    if (fields.length) {
      steps.push(`Set ${fields.join(' and ')} in this request, to a new value or to null.`);
    }
    if (overriding.length) {
      const names = overriding.map(({ name, trackName }) =>
        trackName === null ? name : `${name} (track ${trackName})`,
      );
      steps.push(
        `First clear the model and effort overrides of these agents, or move the agents to another config: ${names.join(', ')}.`,
      );
    }
    throw new ConflictError(
      `The provider of config "${config.name}" cannot change while a model or effort of the old provider stays. ${steps.join(' ')}`,
      {
        code: 'PROVIDER_CHANGE_KEEPS_MODEL',
        configId: config.id,
        fields,
        agents: overriding.map(({ id, name, trackId }) => ({ id, name, trackId })),
      },
    );
  }

  private planPresetConfigRename(
    current: {
      config: typeof profileProviderConfigs.$inferSelect;
      projectId: string | null;
      profileName: string | null;
    },
    newName: string,
  ): ReturnType<typeof planProviderConfigPresetRename> {
    const { profileName } = current;
    if (profileName === null) {
      throw new NotFoundError('Agent profile', current.config.profileId);
    }

    const agentsByProject = new Map<string, string[]>();
    if (current.projectId !== null) agentsByProject.set(current.projectId, []);
    // Presets describe Main. A track's copy of an agent never owns a preset entry.
    const profileAgents = this.db
      .select({ projectId: agents.projectId, name: agents.name })
      .from(agents)
      .where(and(eq(agents.profileId, current.config.profileId), isNull(agents.trackId)))
      .all();
    for (const agent of profileAgents) {
      const names = agentsByProject.get(agent.projectId);
      if (names) names.push(agent.name);
      else agentsByProject.set(agent.projectId, [agent.name]);
    }

    return planProviderConfigPresetRename(
      this.rawClient,
      { oldName: current.config.name, newName },
      Array.from(agentsByProject, ([projectId, agentNames]) => ({
        projectId,
        agentNames,
        profile:
          projectId === current.projectId
            ? { id: current.config.profileId, name: profileName }
            : undefined,
      })),
    );
  }

  async deleteProfileProviderConfig(id: string): Promise<void> {
    const { profileProviderConfigs } = await import('../../db/schema');
    const { eq } = await import('drizzle-orm');

    // Check if any agents reference this config
    const { agents } = await import('../../db/schema');
    const agentRefs = await this.db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.providerConfigId, id))
      .limit(1);

    if (agentRefs.length > 0) {
      throw new ValidationError('Cannot delete provider config: still referenced by agents', {
        configId: id,
        referencingAgentId: agentRefs[0].id,
      });
    }

    await this.db.delete(profileProviderConfigs).where(eq(profileProviderConfigs.id, id));
    logger.info({ configId: id }, 'Deleted profile provider config');
  }

  async reorderProfileProviderConfigs(profileId: string, configIds: string[]): Promise<void> {
    const { profileProviderConfigs } = await import('../../db/schema');
    const { eq } = await import('drizzle-orm');

    await this.txRunner.runImmediateQueued(() => {
      const configs = this.db
        .select({ position: profileProviderConfigs.position })
        .from(profileProviderConfigs)
        .where(eq(profileProviderConfigs.profileId, profileId))
        .all();

      const maxPosition = Math.max(0, ...configs.map((c) => c.position ?? 0));
      const tempBase = maxPosition + 1000;

      for (let i = 0; i < configIds.length; i++) {
        this.db
          .update(profileProviderConfigs)
          .set({ position: tempBase + i })
          .where(eq(profileProviderConfigs.id, configIds[i]))
          .run();
      }

      for (let i = 0; i < configIds.length; i++) {
        this.db
          .update(profileProviderConfigs)
          .set({ position: i })
          .where(eq(profileProviderConfigs.id, configIds[i]))
          .run();
      }
    });

    logger.info({ profileId, configIds }, 'Reordered provider configs');
  }
}
