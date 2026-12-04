/**
 * ScheduledEpics codec — owns the `scheduledEpics` section.
 *
 * Reads `agentNameToId` (agents codec) and `resolveStatusId` (statuses codec) from the
 * ImportContext.
 *
 * Parent-epic title → id uses the project's epics: the replace passes the epics that its
 * transaction read (`existingEpics`), and create reads them from storage. A replace keeps every
 * epic (no codec clears or creates one), hence `requiresState: ['epicsLoaded']`. Fatal in both
 * modes (matrix row 14).
 */
import { ValidationError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { ALL_PROJECT_ROWS } from '../../helpers/project-list-options';
import { agentNameKey } from '../../../storage/models/agent-name-key';
import { exportScheduleDefinition, scheduleParentIdResolver } from '../scheduled-epic-matching';
import type {
  StorageService,
  ScheduledEpicStorage,
} from '../../../storage/interfaces/storage.interface';
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecPlanRuntime,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext } from '../import-context';
import type {
  CodecApplyResult,
  CodecApplyRuntime,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

const logger = createLogger('ScheduledEpicsCodec');

type ScheduledEpicsSection = ParsedTemplatePayload['scheduledEpics'];
interface ScheduledEpicPlan {
  entries: Array<{
    schedule: NonNullable<ScheduledEpicsSection>[number];
    nextRunAt: string | null;
  }>;
  computeNextRunAt: CodecPlanRuntime['computeNextRunAt'];
}

/** Narrow export-state slice the export builder reads (statuses/agents name resolution). */
interface ScheduledEpicsExportState {
  statusesRes: { items: ReadonlyArray<{ id: string; label: string }> };
  agentsRes: { items: ReadonlyArray<{ id: string; name: string }> };
}

// --- Export build (moved from project-export.ts `buildExportScheduledEpics`). ---------
export async function buildExportScheduledEpics(
  projectId: string,
  state: ScheduledEpicsExportState,
  storage: ScheduledEpicStorage & Pick<StorageService, 'getEpic'>,
) {
  const { items: schedules } = await storage.listScheduledEpics(projectId, ALL_PROJECT_ROWS);

  const statusMap = new Map(state.statusesRes.items.map((s) => [s.id, s.label]));
  const agentMap = new Map(state.agentsRes.items.map((a) => [a.id, a.name]));

  const epicTitleCache = new Map<string, string>();

  return Promise.all(
    schedules.map(async (schedule) => {
      let templateParentEpicTitle: string | null = null;
      if (schedule.templateParentEpicId) {
        if (epicTitleCache.has(schedule.templateParentEpicId)) {
          templateParentEpicTitle = epicTitleCache.get(schedule.templateParentEpicId)!;
        } else {
          try {
            const epic = await storage.getEpic(schedule.templateParentEpicId);
            templateParentEpicTitle = epic.title;
            epicTitleCache.set(schedule.templateParentEpicId, epic.title);
          } catch {
            templateParentEpicTitle = null;
          }
        }
      }

      return exportScheduleDefinition(schedule, {
        templateStatusLabel: schedule.templateStatusId
          ? (statusMap.get(schedule.templateStatusId) ?? null)
          : null,
        templateParentEpicTitle,
        templateAgentName: schedule.templateAgentId
          ? (agentMap.get(schedule.templateAgentId) ?? null)
          : null,
      });
    }),
  );
}

class ScheduledEpicsCodec extends PlannedTemplateCodec<ScheduledEpicsSection, ScheduledEpicPlan> {
  readonly declaration = {
    section: 'scheduledEpics',
    reads: ['agentNameToId', 'resolveStatusId'],
    writes: [],
    requiresState: ['epicsLoaded'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): ScheduledEpicsSection {
    return payload.scheduledEpics;
  }

  build() {
    // Export build is invoked directly by project-export via `buildExportScheduledEpics`.
    return [];
  }

  protected prepare(
    schedules: ScheduledEpicsSection,
    _ctx: ImportContext,
    mode: PipelineMode,
    rt: CodecPlanRuntime,
  ): ScheduledEpicPlan {
    return {
      entries: (schedules ?? []).map((schedule) => {
        try {
          return {
            schedule,
            nextRunAt:
              rt.computeNextRunAt?.(schedule.cronExpression, schedule.timezone)?.toISOString() ??
              null,
          };
        } catch (error) {
          if (mode !== 'replace' || !(error instanceof Error)) throw error;
          throw new ValidationError(error.message, { scheduleName: schedule.name });
        }
      }),
      computeNextRunAt: rt.computeNextRunAt,
    };
  }

  protected *write(
    { entries, computeNextRunAt }: ScheduledEpicPlan,
    _ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    const { projectId, storage, scheduleReplacement } = rt;

    // Without schedules, skip the epic read.
    if (entries.length === 0) {
      return { section: 'scheduledEpics', log: { scheduledEpics: 0 } };
    }

    const agentNameToId = _ctx.get('agentNameToId');
    const resolveStatusId = _ctx.get('resolveStatusId');

    const existingEpics =
      rt.existingEpics ??
      (yield* sectionResult(storage.listEpics(projectId, ALL_PROJECT_ROWS))).items;
    const parentEpicId = scheduleParentIdResolver(existingEpics);

    for (const [index, { schedule, nextRunAt }] of entries.entries()) {
      const templateStatusId = schedule.templateStatusLabel
        ? (resolveStatusId(schedule.templateStatusLabel) ?? null)
        : null;

      const templateAgentId = schedule.templateAgentName
        ? (agentNameToId[agentNameKey(schedule.templateAgentName)] ?? null)
        : null;

      const templateParentEpicId = parentEpicId(schedule.templateParentEpicTitle);

      const config = {
        name: schedule.name,
        cronExpression: schedule.cronExpression,
        timezone: schedule.timezone,
        enabled: schedule.enabled,
        titleTemplate: schedule.titleTemplate,
        descriptionTemplate: schedule.descriptionTemplate ?? null,
        templateStatusId,
        templateParentEpicId,
        templateAgentId,
        templateTags: schedule.templateTags,
        allowOverlap: schedule.allowOverlap,
        missedRunPolicy: schedule.missedRunPolicy,
      };
      const matched = scheduleReplacement?.matches.get(index);
      const keepCursor =
        matched?.enabled &&
        schedule.enabled &&
        matched.cronExpression === schedule.cronExpression &&
        matched.timezone === schedule.timezone;
      let cursor = keepCursor ? matched.nextRunAt : nextRunAt;
      // Admission can outlast the first future slot computed during planning.
      if (!keepCursor && rt.atomic && cursor !== null && Date.parse(cursor) <= Date.now()) {
        cursor =
          computeNextRunAt?.(schedule.cronExpression, schedule.timezone)?.toISOString() ?? null;
      }
      if (matched && scheduleReplacement) {
        scheduleReplacement.update(matched.id, config, matched.configVersion, {
          derivedRuntimeState: { nextRunAt: cursor },
        });
      } else {
        yield* sectionResult(
          storage.createScheduledEpic({ ...config, projectId, nextRunAt: cursor }),
        );
      }
    }

    const imported = entries.length;
    logger.info({ projectId, imported }, 'Scheduled epics imported');
    return { section: 'scheduledEpics', log: { scheduledEpics: imported } };
  }
  override afterCommit(
    result: CodecApplyResult,
    runtime: Pick<CodecApplyRuntime, 'scheduledEpicsRefresh'>,
  ): void {
    if (result.log?.scheduledEpics) runtime.scheduledEpicsRefresh?.refreshScheduleWindow();
  }
}

export const scheduledEpicsCodec = new ScheduledEpicsCodec();
