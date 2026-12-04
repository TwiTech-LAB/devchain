/**
 * Statuses codec — owns the `statuses` template section (export build + import apply).
 *
 * Bind and persist status rows before resolving references for mappings, schedules, and settings.
 */
import { createLogger } from '../../../../common/logging/logger';
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecPlanRuntime,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext } from '../import-context';
import {
  bindStatuses,
  createStatusReferenceResolver,
  type StatusIdResolver,
} from '../status-matching';
import type {
  CodecApplyResult,
  ExportBuildContext,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

const logger = createLogger('StatusesCodec');
const TEMP_POSITION_OFFSET = 100000;

type StatusesSection = ParsedTemplatePayload['statuses'];
type StatusesPlan = { statuses: StatusesSection; mappings: CodecPlanRuntime['statusMappings'] };

/** Export builder (moved verbatim from project-export.ts `buildExportStatuses`). */
export function buildExportStatuses(statusesRes: ExportBuildContext['statusesRes']) {
  return statusesRes.items.map((status) => ({
    id: status.id,
    label: status.label,
    color: status.color,
    position: status.position,
    mcpHidden: status.mcpHidden,
  }));
}

class StatusesCodec extends PlannedTemplateCodec<StatusesSection, StatusesPlan> {
  readonly declaration = {
    section: 'statuses',
    reads: [],
    writes: ['statusIdMap', 'resolveStatusId', 'deletedStatusIds'],
    requiresState: ['existingDataCleared'],
    producesState: ['statusesPersisted'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): StatusesSection {
    return payload.statuses;
  }

  build(ctx: ExportBuildContext) {
    return buildExportStatuses(ctx.statusesRes);
  }

  protected prepare(
    section: StatusesSection,
    _ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecPlanRuntime,
  ): StatusesPlan {
    return {
      statuses: section,
      mappings: rt.statusMappings,
    };
  }

  protected *write(
    plan: StatusesPlan,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    const { projectId, storage } = rt;
    const existingStatuses = rt.existingStatuses ?? [];
    const { bindings, unmatched } = bindStatuses(plan.statuses, existingStatuses);

    const statusIdMap: Record<string, string> = {};
    const incomingStatuses: Array<{ label: string; position: number; id: string }> = [];

    // Unmatched statuses survive replace imports, so some may already occupy a previous
    // temporary range, and an exported template can carry positions from that range. Allocate
    // above both the live and the incoming maximum: no temporary position can take an incoming
    // one, and each retained row sorts after every bound row on the next import's tie-break.
    const temporaryPositionBase =
      [...existingStatuses, ...plan.statuses].reduce(
        (max, status) => Math.max(max, status.position),
        0,
      ) + TEMP_POSITION_OFFSET;
    for (const [index, status] of existingStatuses.entries()) {
      yield* sectionResult(
        storage.updateStatus(status.id, {
          position: temporaryPositionBase + index,
        }),
      );
    }

    for (const { status, existing } of bindings) {
      const { label, color, position, mcpHidden } = status;
      const fields = { color, position, mcpHidden };
      // A label-key match takes the incoming spelling, so the next import binds the same row in
      // its exact-label pass.
      const relabel = existing && existing.label.trim() !== label.trim() ? { label } : {};
      const persisted = existing
        ? yield* sectionResult(storage.updateStatus(existing.id, { ...fields, ...relabel }))
        : yield* sectionResult(storage.createStatus({ projectId, label, ...fields }));
      if (status.id) statusIdMap[status.id] = persisted.id;
      incomingStatuses.push({ label, position, id: persisted.id });
    }

    const { resolve, resolveIncoming } = createStatusReferenceResolver(
      incomingStatuses,
      unmatched,
      plan.mappings,
    );
    ctx.set('statusIdMap', statusIdMap);
    ctx.set('resolveStatusId', (label) => resolve(label)?.id);

    const mappingResult = yield* this.applyStatusMappings(
      plan.mappings,
      (label) => resolveIncoming(label)?.id,
      storage,
    );
    // Each mapping source is deleted above (or the section throws).
    ctx.set('deletedStatusIds', Object.keys(plan.mappings ?? {}));

    return { section: 'statuses', log: mappingResult };
  }

  private *applyStatusMappings(
    statusMappings: CodecPlanRuntime['statusMappings'],
    resolveDestinationId: StatusIdResolver,
    storage: CodecProgramRuntime['storage'],
  ): SectionProgram<Record<string, number>> {
    if (!statusMappings || Object.keys(statusMappings).length === 0) {
      return { epicsMapped: 0, statusesDeleted: 0 };
    }

    let epicsMapped = 0;
    let statusesDeleted = 0;

    for (const [oldStatusId, targetLabel] of Object.entries(statusMappings)) {
      const targetStatusId = resolveDestinationId(targetLabel);
      if (!targetStatusId) {
        throw new Error(`Missing imported destination status ${JSON.stringify(targetLabel)}`);
      }

      const remapped = yield* sectionResult(storage.updateEpicsStatus(oldStatusId, targetStatusId));
      epicsMapped += remapped;
      yield* sectionResult(storage.deleteStatus(oldStatusId));
      statusesDeleted++;
    }

    logger.info(
      { epicsMapped, statusesDeleted },
      'Applied status mappings: epics remapped and old statuses deleted',
    );
    return { epicsMapped, statusesDeleted };
  }
}

export const statusesCodec = new StatusesCodec();
