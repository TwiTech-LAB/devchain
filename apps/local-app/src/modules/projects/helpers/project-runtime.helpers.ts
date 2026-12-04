import { createLogger } from '../../../common/logging/logger';
import type { SettingsService } from '../../settings/services/settings.service';
import type { StorageService } from '../../storage/interfaces/storage.interface';
import type { EventFilter } from '../../storage/models/domain.models';
import type { WatchersService } from '../../watchers/services/watchers.service';
import { resolveInitialPrompt, type ProjectSettingsTemplateInput } from './profile-mapping.helpers';
import { ARCHIVE_STATUS_LABEL, type StatusIdResolver } from '../template-codec/status-matching';

import {
  runSectionAsync,
  sectionResult,
  type ImmediateOrAsync,
  type SectionProgram,
} from '../template-codec/section-program';

const logger = createLogger('ProjectsService');

export interface WatcherTemplateInput {
  id?: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  scope: 'all' | 'agent' | 'profile' | 'provider';
  scopeFilterName?: string | null;
  scopeFilterKey?: string;
  pollIntervalMs: number;
  viewportLines: number;
  idleAfterSeconds?: number;
  condition: {
    type: 'contains' | 'regex' | 'not_contains';
    pattern: string;
    flags?: string;
  };
  cooldownMs: number;
  cooldownMode: 'time' | 'until_clear';
  eventName: string;
}

export interface SubscriberTemplateInput {
  id?: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  eventName: string;
  eventFilter?: EventFilter | null;
  actionType: string;
  actionInputs: Record<
    string,
    { source: 'event_field' | 'custom'; eventField?: string; customValue?: string }
  >;
  delayMs: number;
  cooldownMs: number;
  retryOnError: boolean;
  groupName?: string | null;
  position?: number;
  priority?: number;
}

export interface ScopeLookupMaps {
  agentNameToId: Map<string, string>;
  profileNameToId: Map<string, string>;
  providerNameToId: Map<string, string>;
  profileNameRemapMap?: Map<string, string>;
}

export function* createWatchersFromPayloadWithHelper(
  projectId: string,
  watchers: WatcherTemplateInput[],
  maps: ScopeLookupMaps,
  watchersService: ImmediateOrAsync<Pick<WatchersService, 'createWatcher'>>,
): SectionProgram<{ created: number; watcherIdMap: Record<string, string> }> {
  const watcherIdMap: Record<string, string> = {};
  let created = 0;

  for (const watcher of watchers) {
    let scopeFilterId: string | null = null;

    if (watcher.scopeFilterName && watcher.scope !== 'all') {
      const scopeFilterNameLower =
        watcher.scopeFilterKey ?? watcher.scopeFilterName.trim().toLowerCase();

      switch (watcher.scope) {
        case 'agent':
          scopeFilterId = maps.agentNameToId.get(scopeFilterNameLower) ?? null;
          break;
        case 'profile': {
          scopeFilterId = maps.profileNameToId.get(scopeFilterNameLower) ?? null;
          if (!scopeFilterId && maps.profileNameRemapMap) {
            const remappedName = maps.profileNameRemapMap.get(scopeFilterNameLower);
            if (remappedName) {
              scopeFilterId = maps.profileNameToId.get(remappedName) ?? null;
              if (scopeFilterId) {
                logger.info(
                  {
                    projectId,
                    watcherName: watcher.name,
                    originalProfile: watcher.scopeFilterName,
                    remappedProfile: remappedName,
                  },
                  'Watcher profile scope remapped due to provider family selection',
                );
              }
            }
          }
          break;
        }
        case 'provider':
          scopeFilterId = maps.providerNameToId.get(scopeFilterNameLower) ?? null;
          break;
      }

      if (!scopeFilterId) {
        logger.warn(
          {
            projectId,
            watcherName: watcher.name,
            scope: watcher.scope,
            scopeFilterName: watcher.scopeFilterName,
          },
          'Could not resolve scope filter, setting scope to "all"',
        );
      }
    }

    const createdWatcher = yield* sectionResult(
      watchersService.createWatcher({
        projectId,
        name: watcher.name,
        description: watcher.description ?? null,
        enabled: watcher.enabled,
        scope: scopeFilterId ? watcher.scope : 'all',
        scopeFilterId,
        pollIntervalMs: watcher.pollIntervalMs,
        viewportLines: watcher.viewportLines,
        idleAfterSeconds: watcher.idleAfterSeconds ?? 0,
        condition: watcher.condition,
        cooldownMs: watcher.cooldownMs,
        cooldownMode: watcher.cooldownMode,
        eventName: watcher.eventName,
      }),
    );

    if (watcher.id) {
      watcherIdMap[watcher.id] = createdWatcher.id;
    }
    created++;
  }

  return { created, watcherIdMap };
}

export function* createSubscribersFromPayloadWithHelper(
  projectId: string,
  subscribers: SubscriberTemplateInput[],
  storage: ImmediateOrAsync<Pick<StorageService, 'createSubscriber'>>,
): SectionProgram<{ created: number; subscriberIdMap: Record<string, string> }> {
  const subscriberIdMap: Record<string, string> = {};
  let created = 0;

  for (const subscriber of subscribers) {
    const createdSubscriber = yield* sectionResult(
      storage.createSubscriber({
        projectId,
        name: subscriber.name,
        description: subscriber.description ?? null,
        enabled: subscriber.enabled,
        eventName: subscriber.eventName,
        eventFilter: subscriber.eventFilter ?? null,
        actionType: subscriber.actionType,
        actionInputs: subscriber.actionInputs,
        delayMs: subscriber.delayMs,
        cooldownMs: subscriber.cooldownMs,
        retryOnError: subscriber.retryOnError,
        groupName: subscriber.groupName ?? null,
        position: subscriber.position ?? 0,
        priority: subscriber.priority ?? 0,
      }),
    );

    if (subscriber.id) {
      subscriberIdMap[subscriber.id] = createdSubscriber.id;
    }
    created++;
  }

  return { created, subscriberIdMap };
}

export function applyProjectSettingsWithHelper(
  ...args: Parameters<typeof writeProjectSettings>
): Promise<{ initialPromptSet: boolean }> {
  return runSectionAsync(writeProjectSettings(...args));
}

export function* writeProjectSettings(
  projectId: string,
  projectSettings: ProjectSettingsTemplateInput | undefined,
  maps: {
    promptTitleToId: Map<string, string>;
    resolveStatusId: StatusIdResolver;
    /** Statuses that the same import deleted; the stored auto-clean selection drops them. */
    deletedStatusIds?: readonly string[];
    /** Persisted prompt ID resolved from the exported prompt ID. */
    initialPromptId?: string;
  },
  settings: ImmediateOrAsync<Pick<SettingsService, 'setProjectSettings' | 'getAutoCleanStatusIds'>>,
): SectionProgram<{ initialPromptSet: boolean }> {
  const initialPromptId = resolveInitialPrompt(
    projectSettings?.initialPromptTitle,
    maps.initialPromptId,
    (title) => maps.promptTitleToId.get(title),
  );
  const statusLabels = projectSettings?.autoCleanStatusLabels;
  // A supplied list is explicit, also when it is empty; only an absent field is omitted.
  const explicit = statusLabels !== undefined;
  const resolvedIds = (statusLabels ?? [ARCHIVE_STATUS_LABEL])
    .map(maps.resolveStatusId)
    .filter((id): id is string => id !== undefined);
  // An explicit selection replaces the stored one, also when no label resolves. An omitted one
  // keeps the stored selection (or takes the archive status), without the deleted statuses.
  let autoCleanStatusIds: string[] | undefined =
    explicit || resolvedIds.length > 0 ? resolvedIds : undefined;
  const deleted = new Set(maps.deletedStatusIds ?? []);
  if (!autoCleanStatusIds && deleted.size > 0) {
    const stored = yield* sectionResult(settings.getAutoCleanStatusIds(projectId));
    const kept = stored.filter((id) => !deleted.has(id));
    if (kept.length !== stored.length) autoCleanStatusIds = kept;
  }
  const updates = {
    ...(initialPromptId && { initialSessionPromptId: initialPromptId }),
    ...(autoCleanStatusIds && { autoCleanStatusIds }),
    ...(projectSettings?.epicAssignedTemplate && {
      epicAssignedTemplate: projectSettings.epicAssignedTemplate,
    }),
    ...(projectSettings?.messagePoolSettings && {
      messagePoolSettings: projectSettings.messagePoolSettings,
    }),
  };

  if (Object.keys(updates).length > 0) {
    yield* sectionResult(settings.setProjectSettings(projectId, updates));
  }
  return { initialPromptSet: Boolean(initialPromptId) };
}

export function normalizeProfileOptions(options: unknown): string | null {
  if (typeof options === 'string') {
    return options;
  }

  if (options && typeof options === 'object') {
    try {
      return JSON.stringify(options);
    } catch {
      return null;
    }
  }

  return null;
}

function isSqliteUniquenessError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? error.code : undefined;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT_')) return false;
  return (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.includes('UNIQUE constraint failed')
  );
}

export function hasSqliteUniquenessCause(error: unknown): boolean {
  const seen = new Set<object>();
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    if (isSqliteUniquenessError(error)) return true;
    seen.add(error);
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

export function getImportErrorMessage(error: unknown): string {
  const errorCode = (error as { code?: string })?.code;
  if (errorCode === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return 'Import failed: Cannot delete items that are still referenced. Check for cross-project agents using these profiles.';
  }

  if (isSqliteUniquenessError(error)) {
    return 'Import failed: Duplicate entry detected.';
  }

  if (error instanceof Error) {
    if (error.message.includes('FOREIGN KEY constraint failed')) {
      return 'Import failed: Cannot delete items that are still referenced. Check for cross-project agents using these profiles.';
    }
    if (error.message.startsWith('Import failed')) {
      return error.message;
    }
    return `Import failed: ${error.message}`;
  }

  return 'Import failed: An unexpected error occurred.';
}
