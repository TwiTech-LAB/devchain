/**
 * ProviderSettings codec — owns the global `providerSettings` section. These are
 * PROVIDER-LEVEL rows (auto-compact threshold and env merge), NOT a
 * project entity — they mutate the shared provider catalog keyed by provider name.
 *
 * Apply preserves the established provider-settings import contract:
 *  - `autoCompactThreshold` imports ONLY when the local provider's threshold is null;
 *  - `env` merges NON-destructively (local wins), preserving redacted `***` placeholders.
 *    Exports no longer emit provider-level env (a machine-local setting, and the source
 *    of a leaked masked token in the bundled template); apply keeps the merge so older
 *    templates still import.
 *
 * Env semantics here are DISTINCT from config-level env (config env is preserved verbatim
 * via `preserveImportedEnv`; provider env is a local-wins merge) — the two rules must never
 * be unified.
 *
 * Fatal in both modes (matrix row 19). Reads/writes nothing in the ImportContext —
 * provider settings are resolved against live storage, not context maps.
 */
import { preserveImportedEnv } from '../../helpers/profile-mapping.helpers';
import type { ImportContext } from '../import-context';
import type {
  CodecApplyResult,
  CodecApplyRuntime,
  ParsedTemplatePayload,
  PipelineMode,
  TemplateSectionCodec,
} from '../template-section-codec';

type ProviderSettingsSection = ParsedTemplatePayload['providerSettings'];

/** Provider row shape the export builder reads (a slice of `listProvidersByIds` output). */
export interface ProviderExportRow {
  id: string;
  name: string;
  autoCompactThreshold: number | null;
  env?: Record<string, string> | null;
}

// --- Export build (moved from project-export.ts `buildProviderSettings`). ------------
export function buildProviderSettings(providersMap: Map<string, ProviderExportRow>) {
  // Provider-level env is machine-local and never exported. Only the threshold rides
  // a template; a provider with no threshold contributes no row.
  const providerSettings: Array<{ name: string; autoCompactThreshold: number }> = [];

  for (const provider of providersMap.values()) {
    if (provider.autoCompactThreshold != null) {
      providerSettings.push({
        name: provider.name,
        autoCompactThreshold: provider.autoCompactThreshold,
      });
    }
  }

  return providerSettings;
}

class ProviderSettingsCodec implements TemplateSectionCodec<ProviderSettingsSection> {
  readonly declaration = {
    section: 'providerSettings',
    reads: [],
    writes: [],
    modes: ['replace', 'create'],
  } as const;

  pick(payload: ParsedTemplatePayload): ProviderSettingsSection {
    return payload.providerSettings;
  }

  build() {
    // Export build is invoked directly by project-export via `buildProviderSettings`
    // (needs the loaded provider rows + env-scope map + the env filter/sanitize fns).
    return [];
  }

  async apply(
    importedProviderSettings: ProviderSettingsSection,
    _ctx: ImportContext,
    _mode: PipelineMode,
    rt: CodecApplyRuntime,
  ): Promise<CodecApplyResult> {
    const storage = rt.storage;

    if (!importedProviderSettings || importedProviderSettings.length === 0) {
      return { section: 'providerSettings' };
    }

    const allProviders = await storage.listProviders();
    const providerIdsByName = new Map(
      allProviders.items.map((provider) => [provider.name.trim().toLowerCase(), provider.id]),
    );

    let updated = 0;

    for (const setting of importedProviderSettings) {
      const providerId = providerIdsByName.get(setting.name.trim().toLowerCase());
      if (!providerId) continue;

      const env = preserveImportedEnv(sanitizeLegacyClaudeProviderEnv(setting.name, setting.env));
      if (env === null && setting.autoCompactThreshold == null) continue;

      if (
        await storage.mergeProviderSettings(providerId, {
          env,
          autoCompactThreshold: setting.autoCompactThreshold,
        })
      ) {
        updated++;
      }
    }

    return { section: 'providerSettings', log: { providersUpdated: updated } };
  }
}

export const providerSettingsCodec = new ProviderSettingsCodec();

function sanitizeLegacyClaudeProviderEnv(
  providerName: string,
  env: Record<string, string> | null | undefined,
): Record<string, string> | null | undefined {
  if (
    providerName.trim().toLowerCase() !== 'claude' ||
    env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== '1000000'
  ) {
    return env;
  }

  const { CLAUDE_CODE_AUTO_COMPACT_WINDOW: _retiredWindow, ...sanitized } = env;
  return sanitized;
}
