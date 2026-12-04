/**
 * Agents codec — owns the `agents` section. Apply = the legacy `createImportedAgents`:
 * resolve each agent's profile (via `agentProfileMap` + `profileIdMap`) and its provider config
 * (by profileId+providerConfigName), carry `modelOverride` and `effortOverride` verbatim, and
 * report missing profiles or options. Same-profile fallback applies only to ordinary imports.
 *
 * Config resolution reads `selectionEligibleConfigLookupMap` (NOT the full `configLookupMap`):
 * both the explicit lookup and the same-profile fallback consider only selection-eligible
 * configs, so an unpinned agent never binds to a stored-but-deselected config. With no Step-1
 * allowlist the eligible map equals the full map, so binding is unchanged.
 *
 * Declares reads `selectedProfilesByFamily` + `profileIdMap` + `selectionEligibleConfigLookupMap`
 * (the profiles codec writes the latter two) and writes `agentIdMap` + `agentNameToId`.
 */
import { ValidationError } from '../../../../common/errors/error-types';
import { resolveTemplateAgentBinding } from '../../helpers/template-agent-binding.helpers';
import { agentNameKey } from '../../../storage/models/agent-name-key';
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

type AgentsSection = ParsedTemplatePayload['agents'];
type AgentPlan = Array<{ agent: AgentsSection[number]; nameKey: string }>;

// --- Export build (moved from project-export.ts `buildExportAgents`). ---------------
interface ExportAgentRow {
  id: string;
  name: string;
  profileId: string;
  description: string | null;
  providerConfigId: string | null;
  modelOverride: string | null;
  effortOverride?: string | null;
  isProjectOwner: boolean;
}

export function buildExportAgents(
  agentsRes: { items: ReadonlyArray<ExportAgentRow> },
  configIdToInfo: Map<string, { name: string; profileId: string }>,
) {
  return agentsRes.items.map((agent) => {
    let providerConfigName: string | null = null;
    if (agent.providerConfigId) {
      providerConfigName = configIdToInfo.get(agent.providerConfigId)?.name ?? null;
    }

    return {
      id: agent.id,
      name: agent.name,
      profileId: agent.profileId,
      description: agent.description,
      modelOverride: agent.modelOverride ?? null,
      ...(agent.effortOverride != null && { effortOverride: agent.effortOverride }),
      ...(providerConfigName && { providerConfigName }),
      ...(agent.isProjectOwner && { isProjectOwner: true }),
    };
  });
}

class AgentsCodec extends PlannedTemplateCodec<AgentsSection, AgentPlan> {
  readonly declaration = {
    section: 'agents',
    reads: ['selectedProfilesByFamily', 'profileIdMap', 'selectionEligibleConfigLookupMap'],
    writes: ['agentIdMap', 'agentNameToId'],
    producesState: ['agentsPersisted'],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): AgentsSection {
    return payload.agents;
  }

  build() {
    // Export build for agents is invoked directly by project-export via `buildExportAgents`.
    return [];
  }

  protected prepare(agents: AgentsSection): AgentPlan {
    return agents.map((agent) => ({ agent, nameKey: agentNameKey(agent.name) }));
  }

  protected *write(
    agents: AgentPlan,
    ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult> {
    const { projectId, storage } = rt;
    const agentProfileMap = ctx.get('selectedProfilesByFamily').agentProfileMap;
    const profileIdMap = ctx.get('profileIdMap');
    // Bind against the selection-eligible lookup ONLY: an installed-but-deselected config is
    // persisted (in the full map) but must never be an agent's target — not via an explicit
    // providerConfigName, and not via the same-profile fallback below.
    const eligibleConfigLookupMap = ctx.get('selectionEligibleConfigLookupMap');

    const agentIdMap: Record<string, string> = {};
    const agentNameToId = new Map<string, string>();

    for (const { agent, nameKey } of agents) {
      const binding = resolveTemplateAgentBinding(
        agent,
        agentProfileMap,
        profileIdMap,
        eligibleConfigLookupMap,
        rt.applyPreservedRoster,
      );
      if (binding.status === 'profile_not_stored') {
        throw new ValidationError(`Profile mapping missing for agent ${agent.name}`, {
          profileId: binding.sourceProfileId,
        });
      }
      if (binding.status === 'no_selectable_config') {
        throw new ValidationError(`No provider config available for agent ${agent.name}`, {
          profileId: binding.profileId,
          providerConfigName: agent.providerConfigName || null,
        });
      }

      const created = yield* sectionResult(
        storage.createAgent({
          projectId,
          name: agent.name,
          profileId: binding.profileId,
          description: agent.description ?? null,
          providerConfigId: binding.config,
          modelOverride: agent.modelOverride ?? null,
          effortOverride: (agent as { effortOverride?: string | null }).effortOverride ?? null,
          isProjectOwner: agent.isProjectOwner,
        }),
      );

      const agentKey = agent.id || `name:${nameKey}`;
      agentIdMap[agentKey] = created.id;
      agentNameToId.set(nameKey, created.id);
    }

    ctx.set('agentIdMap', agentIdMap);
    ctx.set('agentNameToId', Object.fromEntries(agentNameToId));

    return { section: 'agents', log: { agents: agents.length } };
  }
}

export const agentsCodec = new AgentsCodec();
