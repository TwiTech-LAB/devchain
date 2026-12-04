/**
 * Prompts codec — owns the `prompts` template section (export build + import apply),
 * including prompt tags.
 *
 * Replace-mode apply preserves the legacy `createImportedPrompts` semantics exactly:
 * create each prompt (with tags) and record `promptIdMap` (old id -> new id) plus
 * `createdPrompts` ({id,title}) for downstream initial-prompt resolution.
 */
import {
  PlannedTemplateCodec,
  sectionResult,
  type CodecPlanRuntime,
  type CodecProgramRuntime,
  type SectionProgram,
} from '../section-program';
import type { ImportContext } from '../import-context';
import {
  PROMPT_TRANSFER_POLICY,
  partitionPromptsForTransfer,
} from '../../../../common/prompt-transfer';
import {
  canonicalizePromptTypeTags,
  getPromptType,
  PROMPT_TYPE,
} from '../../../../common/prompt-type';
import type {
  CodecApplyResult,
  ExportBuildContext,
  ParsedTemplatePayload,
  PipelineMode,
} from '../template-section-codec';

type PromptsSection = ParsedTemplatePayload['prompts'];
interface PromptPlan {
  snapshot: boolean;
  skipped: number;
  rows: Array<{ id?: string; title: string; content: string; tags: string[] }>;
}

/** Export builder (moved verbatim from project-export.ts `loadExportPrompts`). */
export async function loadExportPrompts(
  promptsRes: ExportBuildContext['promptsRes'],
  storage: ExportBuildContext['storage'],
): Promise<Array<{ id: string; title: string; content: string; version: number; tags: string[] }>> {
  const fullPrompts = await Promise.all(
    promptsRes.items.map((prompt) => storage.getPrompt(prompt.id)),
  );

  return fullPrompts.map((prompt) => ({
    id: prompt.id,
    title: prompt.title,
    content: prompt.content,
    version: prompt.version,
    tags: prompt.tags,
  }));
}

class PromptsCodec extends PlannedTemplateCodec<PromptsSection, PromptPlan> {
  readonly declaration = {
    section: 'prompts',
    reads: [],
    writes: ['promptIdMap', 'createdPrompts'],
    requiresState: ['existingDataCleared'],
    producesState: ['promptsPersisted'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): PromptsSection {
    return payload.prompts;
  }

  build(ctx: ExportBuildContext) {
    return loadExportPrompts(ctx.promptsRes, ctx.storage);
  }

  protected prepare(
    prompts: PromptsSection,
    _ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecPlanRuntime,
  ): PromptPlan {
    const policy = rt.promptTransferPolicy ?? PROMPT_TRANSFER_POLICY.Template;
    const partition = partitionPromptsForTransfer(prompts, policy);
    return {
      snapshot: policy === PROMPT_TRANSFER_POLICY.Snapshot,
      skipped: partition.retain.length,
      rows: partition.transfer.map(({ id, title, content, tags = [] }) => ({
        id,
        title,
        content,
        tags:
          policy === PROMPT_TRANSFER_POLICY.Template
            ? canonicalizePromptTypeTags(tags, getPromptType(tags, PROMPT_TYPE.System))
            : tags,
      })),
    };
  }

  protected *write(
    plan: PromptPlan,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    const { projectId, storage } = rt;
    const createPrompt = plan.snapshot
      ? rt.snapshotPromptWriter?.createPromptFromSnapshot.bind(rt.snapshotPromptWriter)
      : storage.createPrompt.bind(storage);
    if (!createPrompt) {
      throw new Error('Snapshot prompt writer is unavailable');
    }
    const promptIdMap: Record<string, string> = {};
    const createdPrompts: Array<{ id: string; title: string }> = [];

    for (const { id, ...prompt } of plan.rows) {
      const created = yield* sectionResult(createPrompt({ projectId, ...prompt }));

      if (id) promptIdMap[id] = created.id;
      createdPrompts.push({ id: created.id, title: created.title });
    }

    ctx.set('promptIdMap', promptIdMap);
    ctx.set('createdPrompts', createdPrompts);

    return {
      section: 'prompts',
      log: { created: createdPrompts.length },
      promptTransfer: {
        imported: createdPrompts.length,
        skipped: plan.skipped,
      },
    };
  }
}

export const promptsCodec = new PromptsCodec();
