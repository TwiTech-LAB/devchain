/**
 * Project-settings codec — owns the `projectSettings` section AND the `initialPrompt`
 * resolution (the codec unifies these two related payload fields).
 *
 * The plan merges the settings with `mergeProjectSettingsWithInitialPrompt`; the write calls
 * `writeProjectSettings`. Current imports first resolve the exported prompt id through `promptIdMap`, then fall back to
 * title-based resolution for older payloads without a usable id mapping.
 * A missing prompt (no title match) leaves `initialSessionPromptId` unset (initialPromptSet=false).
 *
 * EXPORT build is `buildProjectSettings` (moved from project-export.ts); it takes already-resolved
 * primitive slices so the codec does not depend on the exporter's `ExportState` shape.
 *
 * Template metadata is not a codec. The replace writes it in the replace transaction after the
 * settings; create writes it after the sections.
 *
 * Ordering: reads `createdPrompts` + `promptIdMap` (prompts codec) and `resolveStatusId`
 * (statuses codec), all produced earlier.
 */
import type { ProjectReplicaSettingKey } from '@devchain/shared';
import {
  partitionPromptsForTransfer,
  PROMPT_TRANSFER_POLICY,
} from '../../../../common/prompt-transfer';
import { writeProjectSettings } from '../../helpers/project-runtime.helpers';
import {
  buildPromptTitleToIdMap,
  mergeProjectSettingsWithInitialPrompt,
  resolveInitialPrompt,
  type ProjectSettingsTemplateInput,
} from '../../helpers/profile-mapping.helpers';
import {
  PlannedTemplateCodec,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext } from '../import-context';
import { ARCHIVE_STATUS_LABEL, statusLabelKey } from '../status-matching';
import type {
  CodecApplyResult,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

/** Export shape of the projectSettings section (moved here from project-export.ts). */
export type ProjectSettingsExport = {
  initialPromptTitle?: string;
  autoCleanStatusLabels?: string[];
  epicAssignedTemplate?: string;
  messagePoolSettings?: {
    enabled?: boolean;
    delayMs?: number;
    maxWaitMs?: number;
    maxMessages?: number;
    separator?: string;
  };
};

/** The codec owns both the projectSettings payload and the sibling initialPrompt field. */
interface ProjectSettingsSection {
  projectSettings: ParsedTemplatePayload['projectSettings'];
  initialPrompt: ParsedTemplatePayload['initialPrompt'];
  prompts: ParsedTemplatePayload['prompts'];
}

interface ProjectSettingsPlan {
  mergedSettings: ProjectSettingsTemplateInput | undefined;
  initialPrompt: ProjectSettingsSection['initialPrompt'];
}

export function getTemplateProjectSettingsMapKeys(
  payload: ParsedTemplatePayload,
  options: {
    mode: PipelineMode;
    existingStatuses?: readonly { label: string }[];
    changesActivePreset?: boolean;
    /** The import's status mappings delete statuses, which leave the stored auto-clean list. */
    deletesStatuses?: boolean;
  },
): ProjectReplicaSettingKey[] {
  const keys: ProjectReplicaSettingKey[] = [];
  const { mode, existingStatuses = [], changesActivePreset, deletesStatuses } = options;
  // Admit the auto-clean map whenever `writeProjectSettings` can write it: a supplied list
  // (also empty), an omitted list whose archive status resolves, or a status deletion.
  const labels = payload.projectSettings?.autoCleanStatusLabels;
  const autoCleanKeys = new Set((labels ?? [ARCHIVE_STATUS_LABEL]).map(statusLabelKey));
  if (
    labels !== undefined ||
    deletesStatuses ||
    [...payload.statuses, ...existingStatuses].some(({ label }) =>
      autoCleanKeys.has(statusLabelKey(label)),
    )
  ) {
    keys.push('autoClean.statusIds');
  }
  if (payload.projectSettings?.messagePoolSettings) keys.push('messagePool.projects');

  if (mode === 'create') {
    keys.push('registryTemplates', 'projectPresets');
    if (templateSetsInitialPrompt(payload)) keys.push('initialSessionPromptIds');
  } else {
    keys.push('initialSessionPromptIds', 'projectPresets');
    if (payload._manifest?.slug) keys.push('registryTemplates');
  }
  if (changesActivePreset) keys.push('projectActivePresets');
  return keys;
}

function templateSetsInitialPrompt(payload: ParsedTemplatePayload): boolean {
  const settings = mergeProjectSettingsWithInitialPrompt(
    payload.prompts,
    payload.initialPrompt,
    payload.projectSettings,
  );
  const { transfer } = partitionPromptsForTransfer(
    payload.prompts,
    PROMPT_TRANSFER_POLICY.Template,
  );
  const promptId = payload.initialPrompt?.promptId;
  const promptById = promptId ? transfer.find((prompt) => prompt.id === promptId) : undefined;
  return Boolean(
    resolveInitialPrompt(settings?.initialPromptTitle, promptById, (title) =>
      transfer.find((prompt) => prompt.title.toLowerCase() === title),
    ),
  );
}

// --- Export build (moved from project-export.ts `buildProjectSettings`). -------------
export function buildProjectSettings(input: {
  initialPromptTitle?: string | null;
  autoCleanStatusIds?: readonly string[];
  statuses: ReadonlyArray<{ id: string; label: string }>;
  epicAssignedTemplate?: string | null;
  poolSettings?: ProjectSettingsExport['messagePoolSettings'];
}): ProjectSettingsExport {
  const projectSettings: ProjectSettingsExport = {};

  if (input.initialPromptTitle) {
    projectSettings.initialPromptTitle = input.initialPromptTitle;
  }

  const autoCleanStatusIds = input.autoCleanStatusIds ?? [];
  if (autoCleanStatusIds.length > 0) {
    const statusMap = new Map(input.statuses.map((status) => [status.id, status.label]));
    const autoCleanLabels = autoCleanStatusIds
      .map((statusId) => statusMap.get(statusId))
      .filter((label): label is string => Boolean(label));
    if (autoCleanLabels.length > 0) {
      projectSettings.autoCleanStatusLabels = autoCleanLabels;
    }
  }

  if (input.epicAssignedTemplate) {
    projectSettings.epicAssignedTemplate = input.epicAssignedTemplate;
  }

  const poolSettings = input.poolSettings;
  if (poolSettings && Object.keys(poolSettings).length > 0) {
    projectSettings.messagePoolSettings = poolSettings;
  }

  return projectSettings;
}

class ProjectSettingsCodec extends PlannedTemplateCodec<
  ProjectSettingsSection,
  ProjectSettingsPlan
> {
  readonly declaration = {
    section: 'projectSettings',
    reads: ['createdPrompts', 'promptIdMap', 'resolveStatusId', 'deletedStatusIds'],
    writes: [],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): ProjectSettingsSection {
    return {
      projectSettings: payload.projectSettings,
      initialPrompt: payload.initialPrompt,
      prompts: payload.prompts,
    };
  }

  build() {
    // Export build is invoked directly by project-export via `buildProjectSettings`.
    return [];
  }

  protected prepare(section: ProjectSettingsSection): ProjectSettingsPlan {
    return {
      mergedSettings: mergeProjectSettingsWithInitialPrompt(
        section.prompts,
        section.initialPrompt,
        section.projectSettings,
      ),
      initialPrompt: section.initialPrompt,
    };
  }

  protected *write(
    section: ProjectSettingsPlan,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    if (!rt.settings) {
      return { section: 'projectSettings', log: { skipped: 'no settings service' } };
    }

    const createdPrompts = ctx.get('createdPrompts');
    const promptIdMap = ctx.get('promptIdMap');
    const resolveStatusId = ctx.get('resolveStatusId');

    const promptTitleToId = buildPromptTitleToIdMap(createdPrompts, promptIdMap);
    const initialPromptId = section.initialPrompt?.promptId
      ? promptIdMap[section.initialPrompt.promptId]
      : undefined;

    const settingsResult = yield* writeProjectSettings(
      rt.projectId,
      section.mergedSettings,
      {
        promptTitleToId,
        resolveStatusId,
        deletedStatusIds: ctx.get('deletedStatusIds'),
        ...(initialPromptId ? { initialPromptId } : {}),
      },
      rt.settings,
    );

    return {
      section: 'projectSettings',
      log: { initialPromptSet: settingsResult.initialPromptSet },
    };
  }
}

export const projectSettingsCodec = new ProjectSettingsCodec();
