export function familyVariantTemplate(referencedHasCopilot = false) {
  const profileId = 'b53469a2-647c-46a9-80f1-507b28a3e762';
  const copilotConfig = { name: 'Copilot option', providerName: 'copilot' };
  return {
    profiles: [
      {
        id: profileId,
        name: 'Worker Claude',
        familySlug: 'Builders',
        provider: { name: 'claude' },
        providerConfigs: [
          { name: 'Claude option', providerName: 'claude' },
          ...(referencedHasCopilot ? [copilotConfig] : []),
        ],
      },
      {
        id: 'fdb317dd-eb30-46be-b8ae-65dfc30e89dd',
        name: 'Worker Z Codex',
        familySlug: 'Builders',
        provider: { name: 'codex' },
        providerConfigs: [{ name: 'Codex option', providerName: 'codex' }],
      },
      ...(referencedHasCopilot
        ? []
        : [
            {
              id: '53f8c646-7018-47af-9c9b-f44e0ff3db33',
              name: 'Worker A Copilot',
              familySlug: 'Builders',
              provider: { name: 'copilot' },
              providerConfigs: [copilotConfig],
            },
          ]),
    ],
    agents: [
      {
        name: 'Worker',
        profileId,
        providerConfigName: 'Claude option',
        modelOverride: 'claude-model',
        effortOverride: 'high',
      },
    ],
  };
}
import { ExportSchema } from '@devchain/shared';
import {
  buildProviderSummary,
  computeFamilyAlternatives,
} from '@/modules/projects/helpers/profile-mapping.helpers';
import type { SetupPreviewResponse } from '@/ui/pages/projects/lib/project-contracts';

export function familyVariantPreview(
  installed: string[],
  referencedHasCopilot = false,
): SetupPreviewResponse {
  const payload = ExportSchema.parse(familyVariantTemplate(referencedHasCopilot));
  const providers = new Set(installed);
  return {
    payload,
    providerSummary: buildProviderSummary(payload.profiles, payload.agents, providers),
    familyAlternatives: computeFamilyAlternatives(payload.profiles, payload.agents, providers)
      .alternatives,
    presetProviderCoverage: [],
    localAvailability: { installedProviders: installed.map((name) => ({ id: name, name })) },
  };
}
