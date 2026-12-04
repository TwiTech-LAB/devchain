import type { ExportData } from '@devchain/shared';
import { resolveFamilyVariants } from '@/common/template-family-variants';
import type { SetupPreviewResponse } from '@/ui/pages/projects/lib/project-contracts';
import {
  agentsThatCannotRun,
  availableConfigs,
  configProviderName,
  profileForAgent,
  resolveWizardFamilyPlan,
  type TemplateAgent,
  type TemplateProfile,
} from './agentPlan';

const normalize = (name: string): string => name.trim().toLowerCase();

/**
 * Lowercased names of the locally installed providers. Read from `localAvailability`, never from
 * `providerSummary`: the summary omits a config provider of a profile without a `familySlug`.
 */
export function installedProviderNames(preview: SetupPreviewResponse): string[] {
  return [...new Set(preview.localAvailability.installedProviders.map((p) => normalize(p.name)))];
}

/** Lowercased names of every provider the template payload references (profile defaults + configs). */
export function referencedProviderNames(payload: SetupPreviewResponse['payload']): Set<string> {
  const referenced = new Set<string>();
  for (const profile of payload.profiles ?? []) {
    if (profile.provider?.name) referenced.add(normalize(profile.provider.name));
    for (const config of profile.providerConfigs ?? []) {
      referenced.add(normalize(config.providerName));
    }
  }
  return referenced;
}

/** Every installed provider the template references, sorted. */
export function installedReferencedProviders(preview: SetupPreviewResponse): string[] {
  const referenced = referencedProviderNames(preview.payload);
  return installedProviderNames(preview)
    .filter((name) => referenced.has(name))
    .sort();
}

export interface SetupProvider {
  name: string;
  installed: boolean;
}

/** Lowercased provider of the option that an agent names (undefined when it names none). */
function namedOptionProvider(agent: TemplateAgent, profiles: TemplateProfile[]) {
  return configProviderName(profileForAgent(agent, profiles), agent.providerConfigName ?? null);
}

export function setupProviderList(
  preview: SetupPreviewResponse,
  currentExport?: ExportData | null,
): SetupProvider[] {
  const { payload, presetProviderCoverage } = preview;
  const agents = payload.agents ?? [];
  const profiles = payload.profiles ?? [];
  const installedNames = installedProviderNames(preview);
  const installed = new Set(installedNames);
  const listed = new Set(
    presetProviderCoverage.flatMap((setup) => setup.referencedProviders.map(normalize)),
  );

  for (const agent of agents) {
    const provider = namedOptionProvider(agent, profiles);
    if (provider) listed.add(provider);
  }

  for (const family of resolveFamilyVariants(profiles, agents, { selectedProviders: installed })) {
    if (!family.referenced || family.variants.length < 2) continue;
    for (const variant of family.availableVariants) {
      for (const provider of variant.providerNames) listed.add(provider);
    }
  }

  if (![...listed].some((name) => installed.has(name))) {
    for (const name of installedReferencedProviders(preview)) listed.add(name);
  }

  const installedListed = [...listed].filter((name) => installed.has(name));
  const uncoveredAgents = new Set(agentsThatCannotRun(payload, installedListed, installedNames));
  const { profilesByFamily } = resolveWizardFamilyPlan(payload, installedNames, installedNames);
  for (const agent of agents) {
    if (!uncoveredAgents.has(agent.name)) continue;
    const original = profileForAgent(agent, profiles);
    const profile = (original?.familySlug && profilesByFamily.get(original.familySlug)) || original;
    for (const config of availableConfigs(profile, installedNames)) {
      listed.add(normalize(config.providerName));
    }
  }

  if (currentExport) {
    const referenced = referencedProviderNames(payload);
    for (const agent of currentExport.agents ?? []) {
      const provider = namedOptionProvider(agent, currentExport.profiles ?? []);
      if (provider && referenced.has(provider)) listed.add(provider);
    }
  }

  return [...listed].sort().map((name) => ({ name, installed: installed.has(name) }));
}

export function defaultSelectedProviders(list: ReadonlyArray<SetupProvider>): string[] {
  return list.filter(({ installed }) => installed).map(({ name }) => name);
}
