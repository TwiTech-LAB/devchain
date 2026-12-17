import { HOW_IT_WORKS_TAG } from '@devchain/shared';
import { randomUUID } from 'node:crypto';
import type { SnapshotPromptWriter } from '../../interfaces/snapshot-prompt-writer.interface';
import type {
  PromptStorage,
  ListResult,
  PromptListFilters,
  PromptSummary,
} from '../../interfaces/storage.interface';
import type {
  CreatePrompt,
  CreateTag,
  Prompt,
  Tag,
  UpdatePrompt,
} from '../../models/domain.models';
import {
  and as andSync,
  asc,
  desc,
  eq as eqSync,
  isNull as isNullSync,
  or as orSync,
  sql,
} from 'drizzle-orm';
import { NotFoundError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import {
  canonicalizePromptTypeTags,
  getPromptType,
  PROMPT_TYPE,
} from '../../../../common/prompt-type';
import {
  promptTags as promptTagsTable,
  prompts as promptsTable,
  tags as tagsTable,
} from '../../db/schema';
import { readProjectMap } from '../../../settings/local/project-settings-slices';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('PromptStorageDelegate');

export interface PromptStorageDelegateDependencies {
  createTag: (data: CreateTag) => Tag;
}

export class PromptStorageDelegate
  extends BaseStorageDelegate
  implements PromptStorage, SnapshotPromptWriter
{
  constructor(
    context: StorageDelegateContext,
    private readonly dependencies: PromptStorageDelegateDependencies,
  ) {
    super(context);
  }

  async createPrompt(data: CreatePrompt): Promise<Prompt> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createPromptInTransaction(data));
  }

  createPromptInTransaction(data: CreatePrompt): Prompt {
    const promptType = getPromptType(data.tags ?? [], PROMPT_TYPE.Custom);
    const canonicalTags = canonicalizePromptTypeTags(data.tags ?? [], promptType);
    return this.insertPrompt(data, canonicalTags);
  }

  async createPromptFromSnapshot(data: CreatePrompt): Promise<Prompt> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.createPromptFromSnapshotInTransaction(data),
    );
  }

  createPromptFromSnapshotInTransaction(data: CreatePrompt): Prompt {
    return this.insertPrompt(data, data.tags ?? []);
  }

  private insertPrompt(data: CreatePrompt, persistedTags: readonly string[]): Prompt {
    this.txRunner.assertActiveOwnership();
    const now = Date.now();
    let createdAt = new Date(now).toISOString();
    if (data.projectId && persistedTags.includes(HOW_IT_WORKS_TAG)) {
      const lastGuide = this.selectTaggedProjectPrompts(data.projectId, HOW_IT_WORKS_TAG)
        .orderBy(desc(promptsTable.createdAt))
        .limit(1)
        .get();
      const previousTime = Date.parse(lastGuide?.createdAt ?? '');
      // Imports can write several guides in one millisecond. Their order must survive a replica copy.
      if (previousTime >= now) createdAt = new Date(previousTime + 1).toISOString();
    }

    const prompt: Prompt = {
      id: randomUUID(),
      ...data,
      tags: [...persistedTags],
      version: 1,
      createdAt,
      updatedAt: createdAt,
    };

    this.db
      .insert(promptsTable)
      .values({
        id: prompt.id,
        projectId: prompt.projectId,
        title: prompt.title,
        content: prompt.content,
        version: prompt.version,
        createdAt: prompt.createdAt,
        updatedAt: prompt.updatedAt,
      })
      .run();

    this.insertPromptTagsSync(prompt.id, persistedTags, data.projectId, createdAt);
    return prompt;
  }

  async getPrompt(id: string): Promise<Prompt> {
    return this.getPromptSync(id);
  }

  async findFirstTaggedProjectPrompt(
    projectId: string,
    tag: string,
  ): Promise<Pick<Prompt, 'id' | 'title' | 'content'> | null> {
    const row = this.selectTaggedProjectPrompts(projectId, tag)
      .orderBy(asc(promptsTable.createdAt), asc(promptsTable.id))
      .limit(1)
      .get();
    return row ? { id: row.id, title: row.title, content: row.content } : null;
  }

  private selectTaggedProjectPrompts(projectId: string, tag: string) {
    return this.db
      .select({
        id: promptsTable.id,
        title: promptsTable.title,
        content: promptsTable.content,
        createdAt: promptsTable.createdAt,
      })
      .from(promptsTable)
      .innerJoin(promptTagsTable, eqSync(promptTagsTable.promptId, promptsTable.id))
      .innerJoin(tagsTable, eqSync(tagsTable.id, promptTagsTable.tagId))
      .where(andSync(eqSync(promptsTable.projectId, projectId), eqSync(tagsTable.name, tag)));
  }

  private getPromptSync(id: string): Prompt {
    const row = this.db
      .select()
      .from(promptsTable)
      .where(eqSync(promptsTable.id, id))
      .limit(1)
      .get();
    if (!row) {
      throw new NotFoundError('Prompt', id);
    }

    const promptTagsResult = this.db
      .select({ tag: tagsTable })
      .from(promptTagsTable)
      .innerJoin(tagsTable, eqSync(promptTagsTable.tagId, tagsTable.id))
      .where(eqSync(promptTagsTable.promptId, id))
      .all();

    return {
      ...row,
      tags: promptTagsResult.map((pt) => pt.tag.name),
    } as Prompt;
  }

  async listPrompts(filters: PromptListFilters = {}): Promise<ListResult<PromptSummary>> {
    return this.listPromptsSync(filters);
  }

  listPromptsSync(filters: PromptListFilters = {}): ListResult<PromptSummary> {
    type SQL = ReturnType<typeof sql>;

    const whereClauses: SQL[] = [];

    // Project filter
    if (filters.projectId !== undefined) {
      whereClauses.push(
        filters.projectId === null
          ? isNullSync(promptsTable.projectId)
          : eqSync(promptsTable.projectId, filters.projectId),
      );
    }

    // Search filter (case-insensitive LIKE on title using lower())
    const searchTerm = filters.q?.trim();
    if (searchTerm) {
      const pattern = `%${searchTerm.toLowerCase()}%`;
      whereClauses.push(sql`lower(${promptsTable.title}) LIKE ${pattern}`);
    }

    // Query prompts (with content for preview)
    const selectFields = {
      id: promptsTable.id,
      projectId: promptsTable.projectId,
      title: promptsTable.title,
      content: promptsTable.content,
      version: promptsTable.version,
      createdAt: promptsTable.createdAt,
      updatedAt: promptsTable.updatedAt,
    };

    const rows = this.db
      .select(selectFields)
      .from(promptsTable)
      .where(andSync(...whereClauses))
      .orderBy(asc(promptsTable.title))
      .all();

    if (!rows.length) {
      return {
        items: [],
        total: 0,
        limit: filters.limit ?? 100,
        offset: filters.offset ?? 0,
      };
    }

    // Fetch tags for each prompt and create content preview
    const PREVIEW_LENGTH = 200;
    const promptsWithTags: PromptSummary[] = rows.map((row) => {
      const tagRows = this.db
        .select({ tagName: tagsTable.name })
        .from(promptTagsTable)
        .innerJoin(tagsTable, eqSync(tagsTable.id, promptTagsTable.tagId))
        .where(eqSync(promptTagsTable.promptId, row.id))
        .all();

      const content = row.content ?? '';
      const contentPreview =
        content.length > PREVIEW_LENGTH ? content.slice(0, PREVIEW_LENGTH) + '…' : content;

      return {
        id: row.id,
        projectId: row.projectId,
        title: row.title,
        contentPreview,
        version: row.version,
        tags: tagRows.map((t) => t.tagName),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });

    const limit = filters.limit ?? 100;
    const offset = filters.offset ?? 0;
    const items = promptsWithTags.slice(offset, offset + limit);

    return {
      items,
      total: promptsWithTags.length,
      limit,
      offset,
    };
  }

  async updatePrompt(id: string, data: UpdatePrompt, expectedVersion: number): Promise<Prompt> {
    logger.info({ id, data, expectedVersion }, 'updatePrompt called with data');
    const result = await this.versionedMutationExecutor.execute({
      resource: 'Prompt',
      id,
      expectedVersion,
      loadCurrent: () => this.getPromptSync(id),
      versionOf: (current) => current.version,
      prepare: ({ current }) => {
        const { tags: requestedTags, ...updateData } = data;
        const newTags =
          requestedTags === undefined
            ? undefined
            : canonicalizePromptTypeTags(
                requestedTags,
                getPromptType(requestedTags, getPromptType(current.tags, PROMPT_TYPE.Custom)),
              );
        return {
          kind: 'write',
          state: { updateData, newTags, now: new Date().toISOString() },
        };
      },
      write: (context, state) =>
        this.db
          .update(promptsTable)
          .set({
            ...state.updateData,
            version: context.nextVersion,
            updatedAt: state.now,
          })
          .where(
            andSync(
              eqSync(promptsTable.id, id),
              eqSync(promptsTable.version, context.actualVersion),
            ),
          )
          .run().changes,
      afterWrite: ({ current }, state) => {
        if (state.newTags !== undefined) {
          this.db.delete(promptTagsTable).where(eqSync(promptTagsTable.promptId, id)).run();
          this.insertPromptTagsSync(id, state.newTags, current.projectId, state.now);
        }
      },
      loadResult: () => this.getPromptSync(id),
    });

    logger.info({ promptId: id }, 'Updated prompt');
    return result;
  }

  private insertPromptTagsSync(
    promptId: string,
    tagNames: readonly string[],
    projectId: string | null,
    now: string,
  ): void {
    for (const tagName of tagNames) {
      const existing = this.db
        .select()
        .from(tagsTable)
        .where(
          andSync(
            eqSync(tagsTable.name, tagName),
            orSync(eqSync(tagsTable.projectId, projectId || ''), isNullSync(tagsTable.projectId)),
          ),
        )
        .limit(1)
        .get();
      const tag = existing ?? this.dependencies.createTag({ projectId, name: tagName });

      this.db.insert(promptTagsTable).values({ promptId, tagId: tag.id, createdAt: now }).run();
    }
  }

  async deletePrompt(id: string): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deletePromptInTransaction(id));
  }

  deletePromptInTransaction(id: string): void {
    this.txRunner.assertActiveOwnership();
    this.db.delete(promptsTable).where(eqSync(promptsTable.id, id)).run();
  }

  async getInitialSessionPrompt(projectId: string | null): Promise<Prompt | null> {
    let promptId: string;
    try {
      const map = readProjectMap(this.rawClient, 'initialSessionPromptIds');
      const selected = projectId ? map?.[projectId] : undefined;
      promptId = typeof selected === 'string' ? selected.trim() : '';
    } catch (error) {
      logger.error({ error }, 'SQLite read failed for initialSessionPromptIds');
      return null;
    }

    if (!promptId) {
      return null;
    }

    try {
      return await this.getPrompt(promptId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        logger.warn({ promptId }, 'Initial session prompt not found');
        return null;
      }
      throw error;
    }
  }
}
