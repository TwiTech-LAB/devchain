import type { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { GUEST_SESSION_PREFIX } from '../../../storage/local/helpers/guest-session';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import type Database from 'better-sqlite3';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'crypto';
import { access, constants } from 'fs/promises';
import { resolve } from 'path';
import { createLogger } from '../../../../common/logging/logger';
import { ValidationError } from '../../../../common/errors/error-types';
import {
  SettingsDto,
  type RegistryTemplateMetadataDto,
  type TemplatePresetDto,
} from '../../dtos/settings.dto';
import type { ProjectPoolSettings, ProjectSettings } from '../../services/settings.constants';
import { decodeStoredString, settingsCodecs } from '../settings-codecs';
import {
  decodeProjectMap,
  mutateProjectSlice,
  readProjectMap,
  readSettingValue,
  writeRawSettingValue,
} from '../project-settings-slices';
import { settingsTerminalChangedEvent } from '../../../events/catalog';
import { settingsActivityChangedEvent } from '../../../events/catalog/settings.activity.changed';
import type { EventsService } from '../../../events/services/events.service';
import {
  PROJECT_REPLICA_SETTING_KEYS,
  PROVIDER_USAGE_SETTINGS_DEFAULTS,
  ProviderUsageSettingsSchema,
  type ProjectReplicaSettingKey,
  type ProviderUsageSettings,
} from '@devchain/shared';

const logger = createLogger('CoreSettingsDelegate');

export const PROVIDER_USAGE_SETTINGS_CHANGED_EVENT = 'settings.provider-usage.changed';

type ProviderUsageSettingsDto = NonNullable<SettingsDto['providerUsage']>;
const PROVIDER_USAGE_FIELDS = Object.keys(
  ProviderUsageSettingsSchema.shape,
) as (keyof ProviderUsageSettings)[];

export interface CoreDelegateContext {
  gate?: ProjectWriteGate;
  sqlite: Database.Database;
  eventEmitter: EventEmitter2;
  events?: Pick<EventsService, 'publishHint'>;
}

export class CoreSettingsDelegate {
  private readonly sqlite: Database.Database;
  private readonly txRunner: TransactionRunner;
  private readonly gate?: ProjectWriteGate;
  private readonly eventEmitter: EventEmitter2;
  private readonly events?: Pick<EventsService, 'publishHint'>;

  constructor(context: CoreDelegateContext) {
    this.sqlite = context.sqlite;
    this.txRunner = new TransactionRunner(context.sqlite);
    this.gate = context.gate;
    this.eventEmitter = context.eventEmitter;
    this.events = context.events;
  }

  getSettings(): SettingsDto {
    const rows = this.sqlite.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;

    const settings: SettingsDto = {};
    for (const row of rows) {
      if (row.key === 'instanceMode' || row.key === 'apiKey') {
        // Skip - no longer used
      } else if (row.key === 'registry.url') {
        const valueStr = decodeStoredString(row.value);
        settings.registry = settings.registry ?? {};
        settings.registry.url = valueStr || undefined;
      } else if (row.key === 'registry.cacheDir') {
        const valueStr = decodeStoredString(row.value);
        settings.registry = settings.registry ?? {};
        settings.registry.cacheDir = valueStr || undefined;
      } else if (row.key === 'registry.checkUpdatesOnStartup') {
        const valueStr = decodeStoredString(row.value);
        settings.registry = settings.registry ?? {};
        settings.registry.checkUpdatesOnStartup = valueStr === 'true';
      } else if (row.key === 'skills.syncOnStartup') {
        settings.skills = settings.skills ?? {};
        settings.skills.syncOnStartup = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'cloud.instanceLabel') {
        // Empty string is the stored form of "no label" (hostname fallback).
        const valueStr = decodeStoredString(row.value);
        settings.cloud = settings.cloud ?? {};
        settings.cloud.instanceLabel = valueStr || null;
      } else if (row.key === 'skills.sources') {
        const sources = settingsCodecs[row.key].decode(row.value);
        if (sources) {
          settings.skills = settings.skills ?? {};
          settings.skills.sources = sources;
        }
      } else if (row.key === 'claudeBinaryPath') {
        settings.claudeBinaryPath = row.value;
      } else if (row.key === 'codexBinaryPath') {
        settings.codexBinaryPath = row.value;
      } else if (row.key === 'dbPath') {
        settings.dbPath = row.value;
      } else if (row.key === 'initialSessionPromptId') {
        const promptId = this.extractPromptId(row.value);
        settings.initialSessionPromptId = promptId ?? null;
      } else if (row.key === 'initialSessionPromptIds') {
        const map = readProjectMap<string | null>(this.sqlite, row.key, row.value);
        if (map) {
          settings.initialSessionPromptIds = map;
        }
      } else if (row.key === 'terminal.seeding.mode') {
        // Legacy field - ignore
      } else if (row.key === 'terminal.scrollback.lines') {
        settings.terminal = settings.terminal ?? {};
        settings.terminal.scrollbackLines = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'terminal.seeding.maxBytes') {
        settings.terminal = settings.terminal ?? {};
        settings.terminal.seedingMaxBytes = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'events.epicAssigned.template') {
        settings.events = {
          epicAssigned: { template: settingsCodecs[row.key].decode(row.value) },
        };
      } else if (row.key === 'terminal.engine') {
        // Legacy field - ignore
      } else if (row.key === 'terminal.inputMode') {
        settings.terminal = settings.terminal ?? {};
        settings.terminal.inputMode = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'terminal.suppressCtrlCWithSelection') {
        settings.terminal = settings.terminal ?? {};
        settings.terminal.suppressCtrlCWithSelection = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'activity.idleTimeoutMs') {
        settings.activity = { idleTimeoutMs: settingsCodecs[row.key].decode(row.value) };
      } else if (row.key === 'autoClean.statusIds') {
        const map = readProjectMap<string[]>(this.sqlite, row.key, row.value);
        if (map) {
          settings.autoClean = settings.autoClean ?? {};
          settings.autoClean.statusIds = map;
        }
      } else if (row.key === 'messagePool.enabled') {
        settings.messagePool = settings.messagePool ?? {};
        settings.messagePool.enabled = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'messagePool.delayMs') {
        settings.messagePool = settings.messagePool ?? {};
        settings.messagePool.delayMs = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'messagePool.maxWaitMs') {
        settings.messagePool = settings.messagePool ?? {};
        settings.messagePool.maxWaitMs = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'messagePool.maxMessages') {
        settings.messagePool = settings.messagePool ?? {};
        settings.messagePool.maxMessages = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'messagePool.separator') {
        settings.messagePool = settings.messagePool ?? {};
        settings.messagePool.separator = settingsCodecs[row.key].decode(row.value);
      } else if (row.key === 'messagePool.projects') {
        const map = readProjectMap<ProjectPoolSettings>(this.sqlite, row.key, row.value);
        if (map) {
          settings.messagePool = settings.messagePool ?? {};
          settings.messagePool.projects = map;
        }
      } else if (row.key === 'messaging.followNote') {
        settings.messaging = { followNote: settingsCodecs[row.key].decode(row.value) };
      } else if (row.key.startsWith('providerUsage.')) {
        settings.providerUsage = settings.providerUsage ?? {};
        this.readProviderUsageSetting(settings.providerUsage, row.key, row.value);
      } else if (row.key === 'registryTemplates') {
        const map = readProjectMap<RegistryTemplateMetadataDto>(this.sqlite, row.key, row.value);
        if (map) {
          settings.registryTemplates = map;
        }
      } else if (row.key === 'projectPresets') {
        const map = readProjectMap<TemplatePresetDto[]>(this.sqlite, row.key, row.value);
        if (map) {
          settings.projectPresets = map;
        }
      } else if (row.key === 'projectActivePresets') {
        const map = readProjectMap<string | null>(this.sqlite, row.key, row.value);
        if (map) {
          settings.projectActivePresets = map;
        }
      }
    }

    const terminal = settings.terminal;
    settings.terminal = {
      scrollbackLines:
        terminal?.scrollbackLines ?? settingsCodecs['terminal.scrollback.lines'].decode(undefined),
      seedingMaxBytes:
        terminal?.seedingMaxBytes ?? settingsCodecs['terminal.seeding.maxBytes'].decode(undefined),
      inputMode: terminal?.inputMode ?? settingsCodecs['terminal.inputMode'].decode(undefined),
      suppressCtrlCWithSelection:
        terminal?.suppressCtrlCWithSelection ??
        settingsCodecs['terminal.suppressCtrlCWithSelection'].decode(undefined),
    };

    settings.messaging ??= { followNote: settingsCodecs['messaging.followNote'].decode(undefined) };

    settings.providerUsage = { ...PROVIDER_USAGE_SETTINGS_DEFAULTS, ...settings.providerUsage };

    logger.debug({ settings }, 'Retrieved settings');
    return settings;
  }

  getSetting(key: string): string | undefined {
    if (key.startsWith(GUEST_SESSION_PREFIX)) return undefined;
    return decodeStoredString(readSettingValue(this.sqlite, key));
  }

  async updateSettings(settings: SettingsDto): Promise<SettingsDto> {
    if (settings.claudeBinaryPath !== undefined && settings.claudeBinaryPath !== '') {
      await this.validateBinaryPath(settings.claudeBinaryPath, 'claude');
    }

    if (settings.codexBinaryPath !== undefined && settings.codexBinaryPath !== '') {
      await this.validateBinaryPath(settings.codexBinaryPath, 'codex');
    }

    const now = new Date().toISOString();
    const stmt = this.sqlite.prepare(`
      INSERT INTO settings (id, key, value, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);

    await this.txRunner.runImmediateQueuedOrJoin(() => {
      if (settings.initialSessionPromptId !== undefined && settings.projectId) {
        this.gate?.assertWritable(settings.projectId);
      }
      this.assertProjectSlicesWritable(settings);
      if (settings.claudeBinaryPath !== undefined) {
        const normalizedPath =
          settings.claudeBinaryPath === '' ? '' : resolve(settings.claudeBinaryPath);
        stmt.run(randomUUID(), 'claudeBinaryPath', normalizedPath, now, now);
      }

      if (settings.codexBinaryPath !== undefined) {
        const normalizedPath =
          settings.codexBinaryPath === '' ? '' : resolve(settings.codexBinaryPath);
        stmt.run(randomUUID(), 'codexBinaryPath', normalizedPath, now, now);
      }

      if (settings.dbPath !== undefined) {
        stmt.run(randomUUID(), 'dbPath', settings.dbPath, now, now);
      }

      if (settings.initialSessionPromptIds) {
        const encodedMap = JSON.stringify(settings.initialSessionPromptIds);
        stmt.run(randomUUID(), 'initialSessionPromptIds', encodedMap, now, now);
      }

      if (settings.initialSessionPromptId !== undefined) {
        if (settings.projectId) {
          this.writeProjectInitialPrompt(settings.projectId, settings.initialSessionPromptId);
        } else {
          const encoded = JSON.stringify(settings.initialSessionPromptId?.trim() ?? '');
          stmt.run(randomUUID(), 'initialSessionPromptId', encoded, now, now);
        }
      }

      const eventTemplate = settings.events?.epicAssigned?.template;
      if (eventTemplate !== undefined) {
        const encoded = settingsCodecs['events.epicAssigned.template'].encode(eventTemplate);
        stmt.run(randomUUID(), 'events.epicAssigned.template', encoded, now, now);
      }

      const idleTimeoutMs = settings.activity?.idleTimeoutMs;
      if (idleTimeoutMs !== undefined) {
        const key = 'activity.idleTimeoutMs';
        const changed =
          settingsCodecs[key].normalize(idleTimeoutMs) !== this.getActivityIdleTimeoutMs();
        stmt.run(randomUUID(), key, settingsCodecs[key].encode(idleTimeoutMs), now, now);
        if (changed) {
          this.txRunner.afterCommit(() => {
            this.events?.publishHint(settingsActivityChangedEvent.name, {});
          });
        }
      }

      const scrollbackLines = settings.terminal?.scrollbackLines;
      if (scrollbackLines !== undefined) {
        const key = 'terminal.scrollback.lines';
        stmt.run(randomUUID(), key, settingsCodecs[key].encode(scrollbackLines), now, now);
      }

      const seedingMaxBytes = settings.terminal?.seedingMaxBytes;
      if (seedingMaxBytes !== undefined) {
        const key = 'terminal.seeding.maxBytes';
        stmt.run(randomUUID(), key, settingsCodecs[key].encode(seedingMaxBytes), now, now);
      }

      const inputMode = settings.terminal?.inputMode;
      if (inputMode !== undefined) {
        const key = 'terminal.inputMode';
        stmt.run(randomUUID(), key, settingsCodecs[key].encode(inputMode), now, now);
      }

      const suppressCtrlCWithSelection = settings.terminal?.suppressCtrlCWithSelection;
      if (suppressCtrlCWithSelection !== undefined) {
        const key = 'terminal.suppressCtrlCWithSelection';
        stmt.run(
          randomUUID(),
          key,
          settingsCodecs[key].encode(suppressCtrlCWithSelection),
          now,
          now,
        );
      }

      if (settings.autoClean?.statusIds !== undefined) {
        const encodedMap = JSON.stringify(settings.autoClean.statusIds);
        stmt.run(randomUUID(), 'autoClean.statusIds', encodedMap, now, now);
      }

      if (settings.messagePool !== undefined) {
        if (settings.messagePool.enabled !== undefined) {
          const key = 'messagePool.enabled';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.messagePool.enabled),
            now,
            now,
          );
        }
        if (settings.messagePool.delayMs !== undefined) {
          const key = 'messagePool.delayMs';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.messagePool.delayMs),
            now,
            now,
          );
        }
        if (settings.messagePool.maxWaitMs !== undefined) {
          const key = 'messagePool.maxWaitMs';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.messagePool.maxWaitMs),
            now,
            now,
          );
        }
        if (settings.messagePool.maxMessages !== undefined) {
          const key = 'messagePool.maxMessages';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.messagePool.maxMessages),
            now,
            now,
          );
        }
        if (settings.messagePool.separator !== undefined) {
          const key = 'messagePool.separator';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.messagePool.separator),
            now,
            now,
          );
        }
        if (settings.messagePool.projects !== undefined) {
          const encodedMap = JSON.stringify(settings.messagePool.projects);
          stmt.run(randomUUID(), 'messagePool.projects', encodedMap, now, now);
        }
      }

      const followNote = settings.messaging?.followNote;
      if (followNote !== undefined) {
        const key = 'messaging.followNote';
        stmt.run(randomUUID(), key, settingsCodecs[key].encode(followNote), now, now);
      }

      const providerUsage = settings.providerUsage;
      if (providerUsage !== undefined) {
        for (const field of PROVIDER_USAGE_FIELDS) {
          const value = providerUsage[field];
          if (value !== undefined) {
            stmt.run(randomUUID(), `providerUsage.${field}`, String(value), now, now);
          }
        }
      }

      if (settings.registry !== undefined) {
        if (settings.registry.url !== undefined) {
          stmt.run(randomUUID(), 'registry.url', JSON.stringify(settings.registry.url), now, now);
        }
        if (settings.registry.cacheDir !== undefined) {
          stmt.run(
            randomUUID(),
            'registry.cacheDir',
            JSON.stringify(settings.registry.cacheDir),
            now,
            now,
          );
        }
        if (settings.registry.checkUpdatesOnStartup !== undefined) {
          stmt.run(
            randomUUID(),
            'registry.checkUpdatesOnStartup',
            String(settings.registry.checkUpdatesOnStartup),
            now,
            now,
          );
        }
      }

      if (settings.skills !== undefined) {
        if (settings.skills.syncOnStartup !== undefined) {
          const key = 'skills.syncOnStartup';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.skills.syncOnStartup),
            now,
            now,
          );
        }
        if (settings.skills.sources !== undefined) {
          const key = 'skills.sources';
          stmt.run(
            randomUUID(),
            key,
            settingsCodecs[key].encode(settings.skills.sources),
            now,
            now,
          );
        }
      }

      const instanceLabel = settings.cloud?.instanceLabel;
      if (instanceLabel !== undefined) {
        stmt.run(
          randomUUID(),
          'cloud.instanceLabel',
          JSON.stringify(instanceLabel ?? ''),
          now,
          now,
        );
      }

      if (settings.registryTemplates !== undefined) {
        const encodedMap = JSON.stringify(settings.registryTemplates);
        stmt.run(randomUUID(), 'registryTemplates', encodedMap, now, now);
      }

      if (settings.projectPresets !== undefined) {
        const encodedMap = JSON.stringify(settings.projectPresets);
        stmt.run(randomUUID(), 'projectPresets', encodedMap, now, now);
      }

      if (settings.projectActivePresets !== undefined) {
        const encodedMap = JSON.stringify(settings.projectActivePresets);
        stmt.run(randomUUID(), 'projectActivePresets', encodedMap, now, now);
      }
    });

    logger.info('Settings updated');

    if (settings.providerUsage !== undefined) {
      this.eventEmitter.emit(PROVIDER_USAGE_SETTINGS_CHANGED_EVENT);
    }

    if (settings.terminal?.scrollbackLines !== undefined) {
      const payload = {
        scrollbackLines: settingsCodecs['terminal.scrollback.lines'].normalize(
          settings.terminal.scrollbackLines,
        ),
      };

      try {
        settingsTerminalChangedEvent.schema.parse(payload);
        this.eventEmitter.emit('settings.terminal.changed', payload);
        logger.debug(payload, 'Emitted settings.terminal.changed event');
      } catch (error) {
        logger.error(
          { ...payload, error },
          'Failed to validate/emit settings.terminal.changed event',
        );
      }
    }

    return this.getSettings();
  }

  private assertProjectSlicesWritable(update: SettingsDto): void {
    if (!this.gate) return;
    const blockedProjectIds = this.gate.listNonWritableProjectIds();
    if (blockedProjectIds.length === 0) return;
    const maps: Record<ProjectReplicaSettingKey, Record<string, unknown> | undefined> = {
      initialSessionPromptIds: update.initialSessionPromptIds,
      'autoClean.statusIds': update.autoClean?.statusIds,
      'messagePool.projects': update.messagePool?.projects,
      registryTemplates: update.registryTemplates,
      projectPresets: update.projectPresets,
      projectActivePresets: update.projectActivePresets,
    };
    for (const key of PROJECT_REPLICA_SETTING_KEYS) {
      const next = maps[key];
      if (next === undefined) continue;
      const stored = this.decodeMapForWholeSettingsUpdate(key);
      for (const projectId of blockedProjectIds) {
        if (JSON.stringify(next[projectId]) !== JSON.stringify(stored[projectId])) {
          this.gate.assertWritable(projectId);
        }
      }
    }
  }

  private decodeMapForWholeSettingsUpdate(key: ProjectReplicaSettingKey) {
    try {
      return decodeProjectMap(this.sqlite, key);
    } catch (error) {
      if (error instanceof ValidationError && error.code === 'PRESETS_UNREADABLE') {
        throw new ValidationError(error.message, error.details, 'SETTINGS_UNREADABLE');
      }
      throw error;
    }
  }

  /** Only a list of status ids authorizes an automatic assignment clear. */
  getAutoCleanStatusIds(projectId: string): string[] {
    const entry = readProjectMap(this.sqlite, 'autoClean.statusIds')?.[projectId];
    if (entry === undefined) return [];
    if (!Array.isArray(entry)) {
      logger.warn({ projectId }, 'Auto-clean status ids of the project are not a list');
      return [];
    }
    return entry.filter((id): id is string => typeof id === 'string');
  }

  async setProjectSettings(projectId: string, settings: ProjectSettings): Promise<void> {
    const updated = await this.txRunner.runImmediateQueuedOrJoin(() =>
      this.writeProjectSettings(projectId, settings),
    );
    if (updated) {
      logger.info({ projectId, updates: Object.keys(settings) }, 'Project settings updated');
    }
  }

  setProjectSettingsInTransaction(projectId: string, settings: ProjectSettings): void {
    this.writeProjectSettings(projectId, settings);
  }

  private writeProjectSettings(projectId: string, settings: ProjectSettings): boolean {
    this.txRunner.assertActiveOwnership();
    const {
      initialSessionPromptId,
      autoCleanStatusIds,
      messagePoolSettings,
      epicAssignedTemplate,
    } = settings;
    const hasSlices =
      initialSessionPromptId !== undefined ||
      autoCleanStatusIds !== undefined ||
      messagePoolSettings !== undefined;
    if (!hasSlices && epicAssignedTemplate === undefined) return false;

    if (hasSlices) this.gate?.assertWritable(projectId);
    if (initialSessionPromptId !== undefined) {
      this.writeProjectInitialPrompt(projectId, initialSessionPromptId);
    }
    if (autoCleanStatusIds !== undefined) {
      mutateProjectSlice(this.sqlite, 'autoClean.statusIds', projectId, () => autoCleanStatusIds);
    }
    if (messagePoolSettings !== undefined) {
      mutateProjectSlice(this.sqlite, 'messagePool.projects', projectId, () => messagePoolSettings);
    }
    if (epicAssignedTemplate !== undefined) {
      const key = 'events.epicAssigned.template';
      writeRawSettingValue(this.sqlite, key, settingsCodecs[key].encode(epicAssignedTemplate));
    }
    return true;
  }

  private writeProjectInitialPrompt(projectId: string, promptId: string | null): void {
    mutateProjectSlice(
      this.sqlite,
      'initialSessionPromptIds',
      projectId,
      () => promptId?.trim() || null,
    );
  }

  getScrollbackLines(): number {
    const key = 'terminal.scrollback.lines';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key));
  }

  getTerminalSeedingMaxBytes(): number {
    const key = 'terminal.seeding.maxBytes';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key));
  }

  getActivityIdleTimeoutMs(): number {
    const key = 'activity.idleTimeoutMs';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key));
  }

  getEpicAssignedTemplate(): string {
    const key = 'events.epicAssigned.template';
    return settingsCodecs[key].effective(readSettingValue(this.sqlite, key));
  }

  getFollowNoteEnabled(): boolean {
    const key = 'messaging.followNote';
    return settingsCodecs[key].decode(readSettingValue(this.sqlite, key));
  }

  getProviderUsageConfig(): ProviderUsageSettings {
    const rows = this.sqlite
      .prepare("SELECT key, value FROM settings WHERE key LIKE 'providerUsage.%'")
      .all() as Array<{ key: string; value: string }>;
    const stored: ProviderUsageSettingsDto = {};
    for (const row of rows) {
      this.readProviderUsageSetting(stored, row.key, row.value);
    }
    return { ...PROVIDER_USAGE_SETTINGS_DEFAULTS, ...stored };
  }

  /** A stored value outside the schema bounds is ignored, so its default applies. */
  private readProviderUsageSetting(
    target: ProviderUsageSettingsDto,
    key: string,
    rawValue: string,
  ): void {
    const value = decodeStoredString(rawValue);
    const field = key.slice('providerUsage.'.length);
    const parsed = ProviderUsageSettingsSchema.partial().safeParse({
      [field]: field === 'enabled' ? value === 'true' : Number(value),
    });
    if (parsed.success) Object.assign(target, parsed.data);
  }

  private async validateBinaryPath(binaryPath: string, providerName: string): Promise<void> {
    if (process.platform === 'win32') {
      logger.warn({ binaryPath, providerName }, 'Binary validation skipped on Windows');
      return;
    }

    const absolutePath = resolve(binaryPath);

    try {
      await access(absolutePath, constants.F_OK | constants.R_OK);
      await access(absolutePath, constants.X_OK);
      logger.info({ binaryPath, absolutePath, providerName }, 'Binary path validated successfully');
    } catch (error) {
      const errorMsg =
        error instanceof Error && 'code' in error && error.code === 'ENOENT'
          ? `Binary not found: ${absolutePath}`
          : `Binary not executable: ${absolutePath}`;

      logger.error({ binaryPath, absolutePath, providerName, error }, 'Binary validation failed');

      throw new ValidationError(errorMsg, {
        provider: providerName,
        path: absolutePath,
        hint: `The ${providerName} binary path must point to an existing executable file. Please check the path and file permissions.`,
      });
    }
  }

  private extractPromptId(value: unknown): string | null {
    if (value === undefined || value === null) {
      return null;
    }

    if (typeof value === 'object') {
      if ('initialSessionPromptId' in (value as Record<string, unknown>)) {
        return this.extractPromptId(
          (value as { initialSessionPromptId?: unknown }).initialSessionPromptId,
        );
      }
      if ('value' in (value as Record<string, unknown>)) {
        return this.extractPromptId((value as { value?: unknown }).value);
      }
      return null;
    }

    const stringValue =
      typeof value === 'number' || typeof value === 'boolean' ? String(value) : (value as string);

    let candidate = stringValue.trim();
    if (!candidate) {
      return null;
    }

    try {
      const parsed = JSON.parse(candidate);
      if (typeof parsed === 'string' && parsed.trim().length > 0) {
        candidate = parsed.trim();
      } else if (parsed && typeof parsed === 'object') {
        return this.extractPromptId(parsed);
      }
    } catch {
      // not JSON encoded
    }

    if (candidate.startsWith('"') && candidate.endsWith('"') && candidate.length >= 2) {
      candidate = candidate.slice(1, -1).trim();
    }

    return candidate.length > 0 ? candidate : null;
  }
}
