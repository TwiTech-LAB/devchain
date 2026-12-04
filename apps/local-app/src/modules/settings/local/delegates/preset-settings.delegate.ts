import type { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import { presetNameKey } from '@devchain/shared';
import type Database from 'better-sqlite3';
import { createLogger } from '../../../../common/logging/logger';
import {
  PresetNameConflictError,
  PresetNotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import {
  PresetInputSchema,
  TemplatePresetDto,
  TemplatePresetSchema,
} from '../../dtos/settings.dto';
import {
  parsedPresets,
  presetsToWrite,
  readStoredPresets,
  type StoredPreset,
} from '../project-preset-references';
import {
  decodeProjectMap,
  mutateProjectSlice,
  readProjectMap,
  readSettingValue,
} from '../project-settings-slices';

const logger = createLogger('PresetSettingsDelegate');

export interface PresetDelegateContext {
  gate?: ProjectWriteGate;
  sqlite: Database.Database;
}

export class PresetSettingsDelegate {
  private readonly sqlite: Database.Database;
  private readonly txRunner: TransactionRunner;
  private readonly gate?: ProjectWriteGate;

  constructor(context: PresetDelegateContext) {
    this.sqlite = context.sqlite;
    this.txRunner = new TransactionRunner(context.sqlite);
    this.gate = context.gate;
  }

  getProjectPresets(projectId: string): TemplatePresetDto[] {
    return this.readProjectPresets(projectId)?.presets ?? [];
  }

  /** Undefined for an unreadable list. A null key marks an entry without a readable name. */
  readProjectPresets(projectId: string):
    | {
        presets: TemplatePresetDto[];
        unparsedNameKeys: ReadonlySet<string | null>;
      }
    | undefined {
    const value = readSettingValue(this.sqlite, 'projectPresets');
    const map = value === undefined ? {} : readProjectMap(this.sqlite, 'projectPresets', value);
    if (!map) return undefined;
    const rawPresets = Object.hasOwn(map, projectId) ? map[projectId] : [];
    if (!Array.isArray(rawPresets)) {
      logger.warn({ projectId }, 'Stored presets of the project are not a list');
      return undefined;
    }

    const entries = readStoredPresets(rawPresets);
    const unparsedNameKeys = new Set<string | null>();
    for (const { stored, preset } of entries) {
      if (!preset) {
        unparsedNameKeys.add(storedNameKey(stored) || null);
        logger.warn({ projectId }, 'Invalid preset found in storage, filtering out');
      }
    }
    return { presets: parsedPresets(entries), unparsedNameKeys };
  }

  readStoredProjectPresets(projectId: string): unknown[] | undefined {
    const map = decodeProjectMap(this.sqlite, 'projectPresets');
    if (!Object.hasOwn(map, projectId)) return undefined;
    const stored = map[projectId];
    if (!Array.isArray(stored)) {
      throw new ValidationError(
        'Stored presets of the project are unreadable',
        { projectId, key: 'projectPresets' },
        'PRESETS_UNREADABLE',
      );
    }
    return stored;
  }

  async restoreStoredProjectPresets(
    projectId: string,
    stored: unknown[] | undefined,
  ): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.restoreStoredProjectPresetsInTransaction(projectId, stored),
    );
  }

  restoreStoredProjectPresetsInTransaction(projectId: string, stored: unknown[] | undefined): void {
    this.mutatePresetsInTransaction(projectId, () => stored);
  }

  async setProjectPresets(projectId: string, presets: unknown[]): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.setProjectPresetsInTransaction(projectId, presets),
    );

    logger.info({ projectId, presetCount: presets.length }, 'Project presets updated');
  }

  setProjectPresetsInTransaction(projectId: string, presets: unknown[]): void {
    const validatedPresets = this.validatePresets(projectId, presets, TemplatePresetSchema);
    this.mutatePresetsInTransaction(projectId, () => validatedPresets);
  }

  async mergeProjectTemplatePresets(
    projectId: string,
    presets: readonly unknown[],
    agentNames: readonly string[],
    teamNames?: readonly string[],
  ): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.mergeProjectTemplatePresetsInTransaction(projectId, presets, agentNames, teamNames),
    );
  }

  mergeProjectTemplatePresetsInTransaction(
    projectId: string,
    presets: readonly unknown[],
    agentNames: readonly string[],
    teamNames?: readonly string[],
  ): void {
    const incoming = this.validatePresets(projectId, presets, PresetInputSchema);
    const incomingNames = new Set(incoming.map(({ name }) => this.normalizeName(name)));
    const agents = new Set(agentNames.map((name) => this.normalizeName(name)));
    const teams = teamNames && new Set(teamNames.map((name) => this.normalizeName(name)));

    this.mutatePresetsInTransaction(projectId, (stored) => {
      const kept: unknown[] = [];
      const userEntries = readStoredPresets(stored).filter(isUserPreset);
      const userPresets = parsedPresets(userEntries);

      for (const preset of userPresets) {
        if (incomingNames.has(this.normalizeName(preset.name))) continue;

        const agentConfigs = preset.agentConfigs.filter(({ agentName }) =>
          agents.has(this.normalizeName(agentName)),
        );
        const teamConfigs = teams
          ? preset.teamConfigs?.filter(({ teamName }) => teams.has(this.normalizeName(teamName)))
          : preset.teamConfigs;

        if (agentConfigs.length === 0 && !teamConfigs?.length) {
          logger.info(
            { projectId, presetName: preset.name },
            'Removed user preset with no remaining entries',
          );
          continue;
        }

        kept.push({
          ...preset,
          agentConfigs,
          ...(teamConfigs === undefined ? {} : { teamConfigs }),
        });
      }

      // A user preset that does not parse stays as stored, unless a template preset replaces it.
      const unparsed = userEntries
        .filter(({ preset, stored }) => {
          const key = storedNameKey(stored);
          return !preset && !(key !== null && incomingNames.has(key));
        })
        .map(({ stored }) => stored);
      const merged = [...incoming, ...kept, ...unparsed];
      return merged.length > 0 ? merged : undefined;
    });
  }

  private validatePresets(
    projectId: string,
    presets: readonly unknown[],
    schema: typeof TemplatePresetSchema | typeof PresetInputSchema,
  ): TemplatePresetDto[] {
    const validatedPresets: TemplatePresetDto[] = [];
    const errors: string[] = [];

    for (let i = 0; i < presets.length; i++) {
      const preset = presets[i];
      const result = schema.safeParse(preset);

      if (result.success) {
        validatedPresets.push(result.data);
      } else {
        const errorIssues = result.error.issues
          .map((issue) => `[${issue.path.join('.')}] ${issue.message}`)
          .join('; ');
        errors.push(`Preset at index ${i}: ${errorIssues}`);
      }
    }

    if (errors.length > 0) {
      throw new ValidationError('Invalid preset data', {
        projectId,
        errors,
      });
    }

    return validatedPresets;
  }

  async clearProjectPresets(projectId: string): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.clearProjectPresetsInTransaction(projectId),
    );

    logger.info({ projectId }, 'Project presets cleared');
  }

  clearProjectPresetsInTransaction(projectId: string): void {
    this.mutatePresetsInTransaction(projectId, () => undefined);
  }

  async createProjectPreset(projectId: string, preset: unknown): Promise<TemplatePresetDto> {
    const result = PresetInputSchema.safeParse(preset);
    if (!result.success) {
      const errorIssues = result.error.issues
        .map((issue) => `[${issue.path.join('.')}] ${issue.message}`)
        .join('; ');
      throw new ValidationError(`Invalid preset data: ${errorIssues}`, {
        projectId,
        issues: result.error.issues,
      });
    }

    const trimmedName = result.data.name.trim();

    if (!trimmedName) {
      throw new ValidationError('Preset name cannot be empty or whitespace only', {
        projectId,
      });
    }

    const validatedPreset: TemplatePresetDto = {
      ...result.data,
      name: trimmedName,
      origin: 'user',
    };
    this.assertUniquePresetTeams(projectId, validatedPreset);

    await this.mutatePresets(projectId, (stored) => {
      const storedPresets = readStoredPresets(stored);
      const normalizedName = trimmedName.toLowerCase();
      const nameExists = storedPresets.some(
        ({ preset }) => preset?.name.toLowerCase() === normalizedName,
      );

      if (nameExists) {
        throw new PresetNameConflictError(
          projectId,
          trimmedName,
          'Choose a different name or delete the existing preset first.',
        );
      }

      return [...presetsToWrite(storedPresets), validatedPreset];
    });

    logger.info({ projectId, presetName: trimmedName }, 'Preset created');
    return validatedPreset;
  }

  async updateProjectPreset(
    projectId: string,
    presetName: string,
    updates: unknown,
  ): Promise<void> {
    await this.mutatePresets(projectId, (stored) => {
      const storedPresets = readStoredPresets(stored);

      const normalizedName = presetName.trim().toLowerCase();
      const presetIndex = findStoredPreset(storedPresets, normalizedName);
      const existingPreset = storedPresets[presetIndex]?.preset;

      if (!existingPreset) {
        throw new PresetNotFoundError(projectId, presetName.trim());
      }

      const mergedPreset = { ...existingPreset };
      if (typeof updates === 'object' && updates !== null) {
        const updateObj = updates as Record<string, unknown>;
        if ('name' in updateObj) {
          if (typeof updateObj.name !== 'string') {
            throw new ValidationError(`Invalid preset update: name must be a string`, {
              projectId,
              presetName,
            });
          }
          mergedPreset.name = updateObj.name;
        }
        if ('description' in updateObj) {
          if (updateObj.description !== null && typeof updateObj.description !== 'string') {
            throw new ValidationError(
              `Invalid preset update: description must be a string or null`,
              {
                projectId,
                presetName,
              },
            );
          }
          mergedPreset.description = updateObj.description;
        }
        if ('agentConfigs' in updateObj) {
          if (!Array.isArray(updateObj.agentConfigs)) {
            throw new ValidationError(`Invalid preset update: agentConfigs must be an array`, {
              projectId,
              presetName,
            });
          }
          mergedPreset.agentConfigs = updateObj.agentConfigs;
        }
        if ('teamConfigs' in updateObj) {
          if (!Array.isArray(updateObj.teamConfigs)) {
            throw new ValidationError('Invalid preset update: teamConfigs must be an array', {
              projectId,
              presetName,
            });
          }
          mergedPreset.teamConfigs = updateObj.teamConfigs;
        }
      }

      const result = TemplatePresetSchema.safeParse(mergedPreset);
      if (!result.success) {
        const errorIssues = result.error.issues
          .map((issue) => `[${issue.path.join('.')}] ${issue.message}`)
          .join('; ');
        throw new ValidationError(`Invalid preset update: ${errorIssues}`, {
          projectId,
          presetName,
          issues: result.error.issues,
        });
      }

      const validatedPreset = result.data;
      const trimmedName = validatedPreset.name.trim();
      const nameChanged = trimmedName.toLowerCase() !== normalizedName;

      validatedPreset.name = trimmedName;
      this.assertUniquePresetTeams(projectId, validatedPreset);

      if (nameChanged) {
        const nameExists = storedPresets.some(
          ({ preset }, idx) =>
            idx !== presetIndex && preset?.name.toLowerCase() === trimmedName.toLowerCase(),
        );

        if (nameExists) {
          throw new PresetNameConflictError(projectId, trimmedName, 'Choose a different name.');
        }
        validatedPreset.origin = 'user';
      }

      const updatedPresets = presetsToWrite(storedPresets);
      updatedPresets.splice(presetIndex, 1);
      updatedPresets.push(validatedPreset);

      if (nameChanged) {
        this.replaceActivePreset(projectId, existingPreset.name, trimmedName);
      }
      return updatedPresets;
    });

    logger.info({ projectId, presetName }, 'Preset updated');
  }

  async deleteProjectPreset(projectId: string, presetName: string): Promise<void> {
    await this.mutatePresets(projectId, (stored) => {
      const storedPresets = readStoredPresets(stored);

      const normalizedName = presetName.trim().toLowerCase();
      const presetIndex = findStoredPreset(storedPresets, normalizedName);
      const deletedPreset = storedPresets[presetIndex]?.preset;

      if (!deletedPreset) {
        throw new PresetNotFoundError(projectId, presetName.trim());
      }

      this.replaceActivePreset(projectId, deletedPreset.name, undefined);
      return presetsToWrite(storedPresets).filter((_, idx) => idx !== presetIndex);
    });

    logger.info({ projectId, presetName }, 'Preset deleted');
  }

  getProjectActivePreset(projectId: string): string | null {
    return readProjectMap<string | null>(this.sqlite, 'projectActivePresets')?.[projectId] ?? null;
  }

  async setProjectActivePreset(projectId: string, presetName: string | null): Promise<void> {
    await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.setProjectActivePresetInTransaction(projectId, presetName),
    );

    logger.info({ projectId, presetName }, 'Project active preset updated');
  }

  setProjectActivePresetInTransaction(projectId: string, presetName: string | null): void {
    this.txRunner.assertActiveOwnership();
    this.gate?.assertWritable(projectId);
    mutateProjectSlice(
      this.sqlite,
      'projectActivePresets',
      projectId,
      () => presetName ?? undefined,
    );
  }

  private replaceActivePreset(
    projectId: string,
    oldName: string,
    newName: string | undefined,
  ): void {
    mutateProjectSlice<string | null>(this.sqlite, 'projectActivePresets', projectId, (active) =>
      active?.toLowerCase() === oldName.toLowerCase() ? newName : active,
    );
  }

  private async mutatePresets(
    projectId: string,
    transform: (stored: unknown) => unknown[] | undefined,
  ): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() =>
      this.mutatePresetsInTransaction(projectId, transform),
    );
  }

  private mutatePresetsInTransaction(
    projectId: string,
    transform: (stored: unknown) => unknown[] | undefined,
  ): void {
    this.txRunner.assertActiveOwnership();
    this.gate?.assertWritable(projectId);
    mutateProjectSlice(this.sqlite, 'projectPresets', projectId, transform);
  }

  private normalizeName(name: string): string {
    return presetNameKey(name);
  }

  private assertUniquePresetTeams(projectId: string, preset: TemplatePresetDto): void {
    const names = new Set<string>();
    for (const { teamName } of preset.teamConfigs ?? []) {
      const normalizedName = this.normalizeName(teamName);
      if (names.has(normalizedName)) {
        throw new ValidationError('Preset cannot contain multiple entries for the same team', {
          projectId,
          presetName: preset.name,
          teamName,
        });
      }
      names.add(normalizedName);
    }
  }
}

function isUserPreset({ stored, preset }: StoredPreset): boolean {
  if (preset) return preset.origin === 'user';
  return (
    typeof stored === 'object' && stored !== null && 'origin' in stored && stored.origin === 'user'
  );
}

/** The normalized name of a stored preset that does not parse, or null without a text name. */
function storedNameKey(stored: unknown): string | null {
  if (typeof stored !== 'object' || stored === null || !('name' in stored)) return null;
  return typeof stored.name === 'string' ? presetNameKey(stored.name) : null;
}

/** The index of the parsed preset with this lowercased name, or -1. */
function findStoredPreset(presets: readonly StoredPreset[], normalizedName: string): number {
  return presets.findIndex(({ preset }) => preset?.name.toLowerCase() === normalizedName);
}
