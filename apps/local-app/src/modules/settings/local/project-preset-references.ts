import { presetNameKey } from '@devchain/shared';
import type Database from 'better-sqlite3';
import { TemplatePresetSchema } from '../dtos/settings.dto';
import type { TemplatePresetDto } from '../dtos/settings.dto';
import { ValidationError } from '../../../common/errors/error-types';
import { decodeProjectMap, mutateProjectSlice, writeSettingValue } from './project-settings-slices';

/** Stored values: a write can keep a preset that no longer matches the schema. */
export type ProjectPresetsMap = Record<string, unknown[]>;

/** A stored preset, and its parsed form when it matches the schema. */
export interface StoredPreset {
  readonly stored: unknown;
  readonly preset: TemplatePresetDto | null;
}

/**
 * Every stored preset of a project, in stored order. Replicas can contain unparsed presets.
 * A present entry that is not a list is refused, so a writer never replaces it as empty.
 */
export function readStoredPresets(stored: unknown): StoredPreset[] {
  if (stored === undefined) return [];
  if (!Array.isArray(stored)) {
    throw new ValidationError(
      'Stored presets of the project are unreadable',
      { key: 'projectPresets' },
      'PRESETS_UNREADABLE',
    );
  }
  return stored.map((value: unknown) => {
    const result = TemplatePresetSchema.safeParse(value);
    return { stored: value, preset: result.success ? result.data : null };
  });
}

/** The list to write: each parsed preset as given, each unparsed preset as stored. */
export function presetsToWrite(presets: readonly StoredPreset[]): unknown[] {
  return presets.map(({ stored, preset }) => preset ?? stored);
}

/** The presets that match the schema, in stored order. */
export function parsedPresets(presets: readonly StoredPreset[]): TemplatePresetDto[] {
  return presets.flatMap(({ preset }) => (preset ? [preset] : []));
}

export function writeProjectPresetsMap(sqlite: Database.Database, map: ProjectPresetsMap): void {
  writeSettingValue(sqlite, 'projectPresets', map);
}

type PresetRecord = Record<string, unknown>;
type ContainsReference = (value: unknown) => boolean;
type RefuseReference = () => never;
type ProfileSelectionMatcher = (selection: PresetRecord, teamName: unknown) => boolean;

interface PresetProfile {
  id: string;
  name: string;
}

interface WrappedPresetReference {
  entity: string;
  contains: (preset: PresetRecord) => boolean;
}

interface PresetReferenceRewrite extends WrappedPresetReference {
  update: (preset: PresetRecord) => PresetRecord;
}

const agentReference = { entries: 'agentConfigs', name: 'agentName', entity: 'agent' } as const;
const teamReference = { entries: 'teamConfigs', name: 'teamName', entity: 'team' } as const;

export function removeAgentFromProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  agentName: string,
): void {
  rewriteNamedEntries(sqlite, projectId, agentReference, agentName, null);
}

export function renameAgentInProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  oldName: string,
  newName: string,
): void {
  rewriteNamedEntries(sqlite, projectId, agentReference, oldName, newName);
}

export function removeTeamFromProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  teamName: string,
): void {
  rewriteNamedEntries(sqlite, projectId, teamReference, teamName, null);
}

export function renameTeamInProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  oldName: string,
  newName: string,
): void {
  rewriteNamedEntries(sqlite, projectId, teamReference, oldName, newName);
}

function rewriteNamedEntries(
  sqlite: Database.Database,
  projectId: string,
  reference: typeof agentReference | typeof teamReference,
  oldName: string,
  newName: string | null,
): void {
  const oldKey = presetNameKey(oldName);
  const newKey = newName === null ? null : presetNameKey(newName);
  const matchesOld = (value: unknown) => matchesName(value, oldKey);
  const containsTarget = (value: unknown) =>
    containsEntry(value, (entry) => containsValue(entry[reference.name], matchesOld));

  updateProjectPresetReferences(sqlite, projectId, {
    entity: reference.entity,
    contains: (preset) => containsTarget(preset[reference.entries]),
    update: (preset) =>
      updateField(preset, reference.entries, (value) =>
        rewriteEntries(
          value,
          namedEntry(reference.name),
          containsTarget,
          unreadableReference(preset, reference.entity),
          (entries) => {
            const source = entries.findIndex((entry) => matchesOld(entry[reference.name]));
            if (source === -1) return entries;
            if (newName === null) {
              return entries.map((entry) => (matchesOld(entry[reference.name]) ? null : entry));
            }

            // A rename collision keeps the first source entry and its settings.
            return entries.map((entry, index) => {
              if (index === source) return { ...entry, [reference.name]: newName };

              const name = entry[reference.name];
              return matchesOld(name) || matchesName(name, newKey) ? null : entry;
            });
          },
        ),
      ),
  });
}

export function renameProfileInProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  profile: PresetProfile,
  newName: string,
): void {
  const owns = profileSelectionOwner(sqlite, projectId, profile);

  updateProjectPresetReferences(sqlite, projectId, {
    entity: 'profile',
    contains: (preset) => containsProfileReference(preset.teamConfigs, owns),
    update: (preset) =>
      rewriteProfileSelections(
        preset,
        owns,
        unreadableReference(preset, 'profile'),
        (selection, teamName) =>
          owns(selection, teamName) ? { ...selection, profileName: newName } : selection,
      ),
  });
}

interface ProviderConfigRename {
  oldName: string;
  newName: string;
}

export interface ProviderConfigPresetScope {
  projectId: string;
  agentNames: readonly string[];
  /** Set only in the project that owns the profile. Global profiles have no team selections. */
  profile?: PresetProfile;
}

interface ProviderConfigPresetRenamePlan {
  projectIds: readonly string[];
  apply: () => boolean;
}

export function renameProviderConfigInProjectPresets(
  sqlite: Database.Database,
  projectId: string,
  {
    oldName,
    newName,
    agentNames,
    profile,
  }: ProviderConfigRename & Omit<ProviderConfigPresetScope, 'projectId'>,
): boolean {
  return planProviderConfigPresetRename(sqlite, { oldName, newName }, [
    { projectId, agentNames, profile },
  ]).apply();
}

/** Plan and apply within the same transaction, with project admission before applying. */
export function planProviderConfigPresetRename(
  sqlite: Database.Database,
  { oldName, newName }: ProviderConfigRename,
  scopes: readonly ProviderConfigPresetScope[],
): ProviderConfigPresetRenamePlan {
  const trimmedName = newName.trim();
  if (!trimmedName) {
    throw new ValidationError('New provider config name cannot be empty or whitespace only', {
      projectId: scopes[0]?.projectId,
    });
  }

  // A global profile without agents still requires a readable presets map for config renames.
  let map: ProjectPresetsMap;
  try {
    map = decodeProjectMap<unknown[]>(sqlite, 'projectPresets');
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return refusedConfigRename(
      scopes.map(({ projectId }) => projectId),
      error,
    );
  }

  const oldKey = presetNameKey(oldName);
  const projectIds: string[] = [];
  const changed: ProjectPresetsMap = {};
  for (const scope of scopes) {
    let matched = false;
    try {
      const rewrite = configPresetRewrite(sqlite, scope, oldKey, () => {
        matched = true;
        return trimmedName;
      });
      const next = changedProjectSlice(map[scope.projectId], rewrite);
      if (matched) projectIds.push(scope.projectId);
      if (next) changed[scope.projectId] = next;
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return refusedConfigRename([...projectIds, scope.projectId], error);
    }
  }

  return {
    projectIds,
    apply: () => {
      if (Object.keys(changed).length === 0) return false;
      writeProjectPresetsMap(sqlite, { ...map, ...changed });
      return true;
    },
  };
}

function refusedConfigRename(
  projectIds: readonly string[],
  error: ValidationError,
): ProviderConfigPresetRenamePlan {
  return {
    projectIds,
    apply: () => {
      throw error;
    },
  };
}

function configPresetRewrite(
  sqlite: Database.Database,
  { projectId, agentNames, profile }: ProviderConfigPresetScope,
  oldKey: string,
  replacement: () => string,
): PresetReferenceRewrite {
  const agentKeys = new Set(agentNames.map(presetNameKey));
  const matchesAgent = (value: unknown) =>
    typeof value === 'string' && agentKeys.has(presetNameKey(value));
  const matchesOld = (value: unknown) => matchesName(value, oldKey);
  const containsOldName = (value: unknown) => containsValue(value, matchesOld);
  const containsAgentConfig = (value: unknown) =>
    containsEntry(
      value,
      (entry) =>
        containsValue(entry.agentName, matchesAgent) && containsOldName(entry.providerConfigName),
    );
  const owns = profile ? profileSelectionOwner(sqlite, projectId, profile) : undefined;
  const containsProfileConfig: ProfileSelectionMatcher = (selection, teamName) =>
    owns !== undefined && containsOldName(selection.configNames) && owns(selection, teamName);

  return {
    entity: 'provider config',
    contains: (preset) =>
      containsAgentConfig(preset.agentConfigs) ||
      (owns !== undefined && containsProfileReference(preset.teamConfigs, containsProfileConfig)),
    update: (preset) => {
      const refuse = unreadableReference(preset, 'provider config');
      const updated = updateField(preset, 'agentConfigs', (value) =>
        rewriteEntries(value, namedEntry('agentName'), containsAgentConfig, refuse, (entries) =>
          entries.map((entry) =>
            matchesAgent(entry.agentName)
              ? updateField(entry, 'providerConfigName', (name) => {
                  if (matchesOld(name)) return replacement();
                  if (containsOldName(name)) refuse();
                  return name;
                })
              : entry,
          ),
        ),
      );
      if (!owns) return updated;

      return rewriteProfileSelections(
        updated,
        containsProfileConfig,
        refuse,
        (selection, teamName) =>
          owns(selection, teamName)
            ? updateField(selection, 'configNames', (names) =>
                rewriteEntries(names, isString, containsOldName, refuse, (entries) =>
                  entries.map((name) => (matchesOld(name) ? replacement() : name)),
                ),
              )
            : selection,
      );
    },
  };
}

function rewriteProfileSelections(
  preset: PresetRecord,
  containsTarget: ProfileSelectionMatcher,
  refuse: RefuseReference,
  update: (selection: PresetRecord, teamName: unknown) => PresetRecord,
): PresetRecord {
  return updateField(preset, 'teamConfigs', (value) =>
    rewriteEntries(
      value,
      (entry): entry is PresetRecord => isRecord(entry) && 'profileSelections' in entry,
      (teams) => containsProfileReference(teams, containsTarget),
      refuse,
      (teams) =>
        teams.map((team) =>
          updateField(team, 'profileSelections', (selections) =>
            rewriteEntries(
              selections,
              namedEntry('profileName'),
              (value) =>
                containsEntry(value, (selection) => containsTarget(selection, team.teamName)),
              refuse,
              (entries) => entries.map((selection) => update(selection, team.teamName)),
            ),
          ),
        ),
    ),
  );
}

function containsProfileReference(
  value: unknown,
  containsTarget: ProfileSelectionMatcher,
  enclosingTeamName?: unknown,
): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsProfileReference(item, containsTarget, enclosingTeamName));
  }
  if (!isRecord(value)) return false;

  const teamName = 'teamName' in value ? value.teamName : enclosingTeamName;
  if ('profileSelections' in value) {
    return containsEntry(value.profileSelections, (selection) =>
      containsTarget(selection, teamName),
    );
  }
  return (
    containsTarget(value, teamName) ||
    Object.values(value).some((item) => containsProfileReference(item, containsTarget, teamName))
  );
}

function profileSelectionOwner(
  sqlite: Database.Database,
  projectId: string,
  profile: PresetProfile,
): ProfileSelectionMatcher {
  const key = presetNameKey(profile.name);
  const containsName = (value: unknown) => containsValue(value, (name) => matchesName(name, key));
  // The profile row may already have its new name. Resolve ownership using the original one.
  const namesByProfileId = new Map([[profile.id, profile.name.trim()]]);
  const profiles = sqlite
    .prepare('SELECT id, name FROM agent_profiles WHERE project_id = ? AND id <> ?')
    .all(projectId, profile.id) as PresetProfile[];
  for (const candidate of profiles) {
    if (presetNameKey(candidate.name) === key) {
      namesByProfileId.set(candidate.id, candidate.name.trim());
    }
  }
  if (namesByProfileId.size === 1) return (selection) => containsName(selection.profileName);

  // Presets describe Main. A track's copy of a team has the same name and never owns a selection.
  const teamsByName = new Map<string, Map<string, string[]>>();
  const links = sqlite
    .prepare(
      `SELECT t.id AS teamId, t.name AS teamName, tp.profile_id AS profileId
       FROM teams t
       LEFT JOIN team_profiles tp ON tp.team_id = t.id
       WHERE t.project_id = ? AND t.track_id IS NULL`,
    )
    .all(projectId) as { teamId: string; teamName: string; profileId: string | null }[];
  for (const { teamId, teamName, profileId } of links) {
    const teamKey = presetNameKey(teamName);
    const teams = teamsByName.get(teamKey) ?? new Map<string, string[]>();
    teamsByName.set(teamKey, teams);
    const candidates = teams.get(teamId) ?? [];
    teams.set(teamId, candidates);
    if (profileId !== null && namesByProfileId.has(profileId)) candidates.push(profileId);
  }

  return (selection, teamName) => {
    if (!isString(teamName)) return false;
    const name = selection.profileName;

    const teams = teamsByName.get(presetNameKey(teamName));
    if (teams?.size !== 1) return false;
    const [linkedProfiles] = teams.values();
    if (linkedProfiles.length === 1) return linkedProfiles[0] === profile.id && containsName(name);
    if (!isString(name)) return false;

    const exact = linkedProfiles.filter((id) => namesByProfileId.get(id) === name.trim());
    return exact.length === 1 && exact[0] === profile.id;
  };
}

/** The caller owns write admission and the transaction for every cascade. */
function updateProjectPresetReferences(
  sqlite: Database.Database,
  projectId: string,
  rewrite: PresetReferenceRewrite,
): void {
  mutateProjectSlice(
    sqlite,
    'projectPresets',
    projectId,
    (value) => changedProjectSlice(value, rewrite) ?? value,
  );
}

/** The rewritten presets of one project, or null when its value is not a list or nothing changed. */
function changedProjectSlice(value: unknown, rewrite: PresetReferenceRewrite): unknown[] | null {
  const current = readProjectSlice(value, rewrite);
  if (!current) return null;

  const next = rewriteProjectPresets(current, rewrite);
  return JSON.stringify(next) === JSON.stringify(current) ? null : next;
}

function rewriteProjectPresets(
  current: readonly unknown[],
  rewrite: PresetReferenceRewrite,
): unknown[] {
  return current.map((preset) => {
    if (isRecord(preset)) return rewrite.update(preset);

    refuseNestedReference(preset, rewrite);
    return preset;
  });
}

/**
 * The stored presets of one project, or null when the value is not a list. A value that is not a
 * list stays as stored, but it refuses when an object in it names the target: no entity write may
 * leave that reference behind.
 */
function readProjectSlice(value: unknown, reference: WrappedPresetReference): unknown[] | null {
  if (Array.isArray(value)) return value;

  refuseNestedReference(value, reference);
  return null;
}

/** Refuses when an object at any depth of `value` names the target. */
function refuseNestedReference(value: unknown, reference: WrappedPresetReference): void {
  if (Array.isArray(value)) {
    for (const item of value) refuseNestedReference(item, reference);
    return;
  }
  if (!isRecord(value)) return;

  if (reference.contains(value)) unreadableReference(value, reference.entity)();
  for (const item of Object.values(value)) refuseNestedReference(item, reference);
}

function updateField(preset: PresetRecord, field: string, update: (value: unknown) => unknown) {
  const current = preset[field];
  const next = update(current);
  return next === current ? preset : { ...preset, [field]: next };
}

/** The transform returns one result per readable entry. Null removes that entry. */
function rewriteEntries<T>(
  value: unknown,
  isReadable: (value: unknown) => value is T,
  containsTarget: ContainsReference,
  refuse: RefuseReference,
  update: (entries: readonly T[]) => readonly (T | null)[],
): unknown {
  if (!Array.isArray(value)) {
    if (containsTarget(value)) refuse();
    return value;
  }

  const updated = update(value.filter(isReadable));
  let index = 0;
  return value.flatMap((entry: unknown) => {
    if (isReadable(entry)) {
      const next = updated[index++];
      return next === null ? [] : [next];
    }
    if (containsTarget(entry)) refuse();
    return [entry];
  });
}

function unreadableReference(preset: PresetRecord, entity: string): RefuseReference {
  return () => {
    throw new ValidationError(
      `A stored preset names the ${entity} in a form that cannot be updated`,
      {
        code: 'PRESET_REFERENCE_UNREADABLE',
        presetName: typeof preset.name === 'string' ? preset.name : null,
      },
      'PRESET_REFERENCE_UNREADABLE',
    );
  };
}

function containsEntry(value: unknown, matches: (entry: PresetRecord) => boolean): boolean {
  return containsValue(value, (entry) => isRecord(entry) && matches(entry));
}

function containsValue(value: unknown, matches: ContainsReference): boolean {
  if (matches(value)) return true;
  if (Array.isArray(value)) return value.some((item) => containsValue(item, matches));
  return isRecord(value) && Object.values(value).some((item) => containsValue(item, matches));
}

function matchesName(value: unknown, key: string | null | undefined): boolean {
  return typeof value === 'string' && presetNameKey(value) === key;
}

function namedEntry(field: string): (value: unknown) => value is PresetRecord {
  return (value): value is PresetRecord => isRecord(value) && typeof value[field] === 'string';
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isRecord(value: unknown): value is PresetRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
