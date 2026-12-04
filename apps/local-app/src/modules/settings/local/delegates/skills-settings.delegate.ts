import { mergeSourceSwitches } from '../../../storage/local/helpers/skill-source-switches';
import type Database from 'better-sqlite3';
import { createLogger } from '../../../../common/logging/logger';
import { ValidationError } from '../../../../common/errors/error-types';
import { isAlwaysEnabledSkillSource } from '../../../../common/constants/built-in-skill-sources';

import { readSettingValue, writeRawSettingValue } from '../project-settings-slices';
import { decodeStoredString, settingsCodecs } from '../settings-codecs';

const logger = createLogger('SkillsSettingsDelegate');

export interface CompletedSkillSync {
  commit: string;
  skillCount: number;
}

export type HomePushedSkillSource =
  | { name: string; kind: 'community' }
  | { name: string; kind: 'local'; homeFolderPath: string; contentHash: string };

export interface SkillsDelegateContext {
  sqlite: Database.Database;
}

export class SkillsSettingsDelegate {
  private readonly sqlite: Database.Database;

  constructor(context: SkillsDelegateContext) {
    this.sqlite = context.sqlite;
  }

  getSkillsSyncOnStartup(): boolean {
    const key = 'skills.syncOnStartup';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key));
  }

  setSkillsSyncOnStartup(enabled: boolean): void {
    const key = 'skills.syncOnStartup';
    writeRawSettingValue(this.sqlite, key, settingsCodecs[key].encode(enabled));
    logger.info({ enabled }, 'Skills syncOnStartup updated');
  }

  getSkillsCompletedSyncs(): Record<string, CompletedSkillSync> {
    const raw = decodeStoredString(readSettingValue(this.sqlite, 'skills.completedSyncs'));
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed).filter(
          ([, entry]) =>
            entry &&
            typeof entry === 'object' &&
            typeof entry.commit === 'string' &&
            Number.isSafeInteger(entry.skillCount) &&
            entry.skillCount >= 0,
        ),
      );
    } catch (error) {
      logger.warn({ error }, 'Failed to parse skills.completedSyncs setting');
      return {};
    }
  }

  setSkillCompletedSync(sourceName: string, entry: CompletedSkillSync): void {
    const current = this.getSkillsCompletedSyncs();
    writeRawSettingValue(
      this.sqlite,
      'skills.completedSyncs',
      JSON.stringify({
        ...current,
        [sourceName.trim().toLowerCase()]: entry,
      }),
    );
  }

  /** Switch map every reader uses: an always-enabled source never appears, so it reads as on. */
  getSkillSourcesEnabled(): Record<string, boolean> {
    return this.readSkillSourcesMap(false);
  }

  /**
   * The stored switch map with legacy values of always-enabled sources kept.
   * Not for deciding enablement: only for writes that must see those values,
   * e.g. a baseline that turns a legacy "off" into a sync.
   */
  getStoredSkillSourcesEnabled(): Record<string, boolean> {
    return this.readSkillSourcesMap(true);
  }

  private readSkillSourcesMap(keepAlwaysEnabled: boolean): Record<string, boolean> {
    const key = 'skills.sources';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key), keepAlwaysEnabled) ?? {};
  }

  async setSkillSourceEnabled(sourceName: string, enabled: boolean): Promise<void> {
    const normalizedSourceName = sourceName.trim().toLowerCase();
    if (!normalizedSourceName) {
      throw new ValidationError('sourceName is required.', { fieldName: 'sourceName' });
    }

    const current = this.getSkillSourcesEnabled();
    if (!isAlwaysEnabledSkillSource(normalizedSourceName)) {
      current[normalizedSourceName] = enabled;
    }

    const key = 'skills.sources';
    writeRawSettingValue(this.sqlite, key, settingsCodecs[key].encode(current));

    logger.info({ sourceName: normalizedSourceName, enabled }, 'Skill source enablement updated');
  }

  /** Compares against the stored map so a legacy "off" of an always-enabled source gets rewritten. */
  mergeSkillSourcesEnabled(homeEffective: Record<string, boolean>): Record<string, boolean> {
    const current = this.getStoredSkillSourcesEnabled();
    const merged = mergeSourceSwitches(homeEffective, current);
    for (const key of Object.keys(merged)) {
      if (isAlwaysEnabledSkillSource(key)) merged[key] = true;
    }
    if (
      Object.keys(merged).length === Object.keys(current).length &&
      Object.entries(merged).every(([key, value]) => current[key] === value)
    )
      return merged;
    const key = 'skills.sources';
    writeRawSettingValue(this.sqlite, key, settingsCodecs[key].encode(merged, true));
    return merged;
  }

  getHomePushedSkillSources(): HomePushedSkillSource[] {
    const raw = readSettingValue(this.sqlite, 'host.homeSkillSources');
    return raw ? JSON.parse(raw) : [];
  }

  setHomePushedSkillSources(sources: HomePushedSkillSource[]): void {
    const value = JSON.stringify(sources);
    if (readSettingValue(this.sqlite, 'host.homeSkillSources') === value) return;
    writeRawSettingValue(this.sqlite, 'host.homeSkillSources', value);
  }
}
