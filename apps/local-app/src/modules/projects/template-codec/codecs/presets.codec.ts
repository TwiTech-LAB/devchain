/**
 * Presets codec merges incoming template presets with user presets against the saved roster.
 *
 * EXPORT is not owned by this codec: presets export is driven by the export options
 * (`presetsOverride` merged with stored presets via `resolveExportPresets` in project-export.ts),
 * which is an options concern rather than a pure project-state projection. It stays in
 * project-export until the export path is migrated. `build()` is therefore a placeholder.
 */
import { extractTemplatePresets } from '../../helpers/profile-mapping.helpers';
import { ALL_PROJECT_ROWS } from '../../helpers/project-list-options';
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext } from '../import-context';
import type {
  CodecApplyResult,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

type PresetsSection = ParsedTemplatePayload['presets'];

class PresetsCodec extends PlannedTemplateCodec<
  PresetsSection,
  ReturnType<typeof extractTemplatePresets>
> {
  readonly declaration = {
    section: 'presets',
    reads: [],
    writes: [],
    requiresState: ['agentsPersisted'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): PresetsSection {
    return payload.presets;
  }

  build() {
    // Presets export is options-driven and remains in project-export (see file header).
    return [];
  }

  protected prepare(presets: PresetsSection): ReturnType<typeof extractTemplatePresets> {
    return extractTemplatePresets({ presets });
  }

  protected *write(
    templatePresets: ReturnType<typeof extractTemplatePresets>,
    _ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    if (!rt.settings) {
      return { section: 'presets', log: { skipped: 'no settings service' } };
    }

    const { projectId } = rt;
    const agents = yield* sectionResult(rt.storage.listAgents(projectId, 'main', ALL_PROJECT_ROWS));
    const teams = yield* sectionResult(
      rt.teamsService?.listTeams(projectId, 'main', ALL_PROJECT_ROWS),
    );
    yield* sectionResult(
      rt.settings.mergeProjectTemplatePresets(
        projectId,
        templatePresets,
        agents.items.map(({ name }) => name),
        teams?.items.map(({ name }) => name),
      ),
    );
    return { section: 'presets', log: { presets: templatePresets.length, action: 'merged' } };
  }
}

export const presetsCodec = new PresetsCodec();
