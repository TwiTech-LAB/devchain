import { buildProviderConfigLookupKey } from './template-agent-binding.helpers';
import { planTrackRebind, resolveTrackRebindIds, type TrackRebindInput } from './track-rebind';

// Layer: unit. The plan is a pure function of rows; the import integration tests cover the writes.

const providers = [
  { id: 'claude-id', name: 'Claude' },
  { id: 'codex-id', name: 'codex' },
];
const profiles = [
  { id: 'coder', name: 'Coder', familySlug: 'coder-family' },
  { id: 'coder-legacy', name: 'Coder Legacy', familySlug: 'coder-legacy' },
  { id: 'reviewer', name: 'Reviewer', familySlug: 'Review' },
  { id: 'orphan', name: 'Orphan', familySlug: null },
];
const configs = [
  { id: 'coder-opus', profileId: 'coder', name: 'opus', providerId: 'claude-id' },
  { id: 'coder-sonnet', profileId: 'coder', name: 'Sonnet', providerId: 'claude-id' },
  { id: 'coder-gone', profileId: 'coder', name: 'gone', providerId: 'claude-id' },
  { id: 'legacy-opus', profileId: 'coder-legacy', name: 'Opus', providerId: 'claude-id' },
  { id: 'legacy-haiku', profileId: 'coder-legacy', name: 'haiku', providerId: 'claude-id' },
  { id: 'reviewer-default', profileId: 'reviewer', name: 'default', providerId: 'claude-id' },
  { id: 'orphan-default', profileId: 'orphan', name: 'default', providerId: 'claude-id' },
];
const targets: TrackRebindInput['targets'] = [
  {
    key: 'coder-key',
    name: ' coder ',
    familySlug: 'other-family',
    configs: [
      { name: 'Opus', providerName: 'claude', eligible: true },
      { name: 'sonnet', providerName: 'codex', eligible: true },
      { name: 'haiku', providerName: 'claude', eligible: true },
    ],
  },
  {
    key: 'review-key',
    name: 'Code Review',
    familySlug: 'review',
    configs: [
      { name: 'default', providerName: 'claude', eligible: false },
      { name: 'review', providerName: 'claude', eligible: true },
    ],
  },
  {
    key: 'legacy-key',
    name: 'Coder Legacy',
    familySlug: 'coder-legacy',
    configs: [{ name: 'Opus', providerName: 'codex', eligible: false }],
  },
];

function plan(input: Partial<TrackRebindInput>) {
  return planTrackRebind({
    trackNames: new Map([['track-1', 'Feature']]),
    agents: [],
    teams: [],
    profiles,
    configs,
    providers,
    targets,
    ...input,
  });
}

function agent(profileId: string, providerConfigId: string) {
  return {
    id: 'agent-1',
    name: 'Worker',
    trackId: 'track-1',
    profileId,
    providerConfigId,
    modelOverride: 'model',
    effortOverride: 'high',
  };
}

describe('planTrackRebind', () => {
  it.each([
    {
      rule: 'matches the profile by name and keeps overrides for the same config and provider',
      row: agent('coder', 'coder-opus'),
      expected: { profileKey: 'coder-key', configName: 'Opus', clearOverrides: false },
    },
    {
      rule: 'clears overrides when the config of the same name has another provider',
      row: agent('coder', 'coder-sonnet'),
      expected: { profileKey: 'coder-key', configName: 'sonnet', clearOverrides: true },
    },
    {
      rule: 'falls back to the first eligible config and clears overrides',
      row: agent('coder', 'coder-gone'),
      expected: { profileKey: 'coder-key', configName: 'Opus', clearOverrides: true },
    },
    {
      rule: 'matches the profile by family and skips an ineligible config of the same name',
      row: agent('reviewer', 'reviewer-default'),
      expected: { profileKey: 'review-key', configName: 'review', clearOverrides: true },
    },
  ])('$rule', ({ row, expected }) => {
    expect(plan({ agents: [row] })).toEqual({
      agents: [{ agentId: 'agent-1', ...expected }],
      teams: [],
      unmatched: [],
    });
  });

  it.each([
    { rule: 'no matching profile', row: agent('orphan', 'orphan-default'), profileName: 'Orphan' },
    {
      rule: 'no eligible config in the matched profile',
      row: agent('coder-legacy', 'legacy-opus'),
      profileName: 'Coder Legacy',
    },
  ])('reports the agent as unmatched for $rule', ({ row, profileName }) => {
    expect(plan({ agents: [row] })).toEqual({
      agents: [],
      teams: [],
      unmatched: [{ trackName: 'Feature', agentName: 'Worker', profileName }],
    });
  });

  it.each([
    {
      rule: 'keeps an unrestricted link unrestricted',
      team: { profileIds: ['reviewer'], profileConfigSelections: [] },
      links: [{ profileKey: 'review-key', configNames: null }],
    },
    {
      rule: 'maps restricted configs by name and drops a config with no match',
      team: {
        profileIds: ['coder'],
        profileConfigSelections: [{ profileId: 'coder', configIds: ['coder-opus', 'coder-gone'] }],
      },
      links: [{ profileKey: 'coder-key', configNames: ['Opus'] }],
    },
    {
      rule: 'drops a restricted link with no config left and a link with no profile',
      team: {
        profileIds: ['coder', 'orphan'],
        profileConfigSelections: [{ profileId: 'coder', configIds: ['coder-gone'] }],
      },
      links: [],
    },
    {
      rule: 'merges two restricted links to one profile without a duplicate config',
      team: {
        profileIds: ['coder', 'coder-legacy-as-coder'],
        profileConfigSelections: [
          { profileId: 'coder', configIds: ['coder-opus'] },
          {
            profileId: 'coder-legacy-as-coder',
            configIds: ['legacy-as-coder-opus', 'legacy-haiku'],
          },
        ],
      },
      links: [{ profileKey: 'coder-key', configNames: ['Opus', 'haiku'] }],
    },
    {
      rule: 'merges to an unrestricted link when one of the links is unrestricted',
      team: {
        profileIds: ['coder', 'coder-legacy-as-coder'],
        profileConfigSelections: [{ profileId: 'coder', configIds: ['coder-opus'] }],
      },
      links: [{ profileKey: 'coder-key', configNames: null }],
    },
  ])('$rule', ({ team, links }) => {
    const result = plan({
      teams: [{ id: 'team-1', ...team }],
      profiles: [
        ...profiles,
        { id: 'coder-legacy-as-coder', name: 'Old', familySlug: 'OTHER-family' },
      ],
      configs: [
        ...configs,
        {
          id: 'legacy-as-coder-opus',
          profileId: 'coder-legacy-as-coder',
          name: 'opus',
          providerId: 'claude-id',
        },
        { ...configs[4], profileId: 'coder-legacy-as-coder' },
      ],
    });

    expect(result.teams).toEqual([{ teamId: 'team-1', links }]);
  });

  // Stored profile names are unique by their exact text, so two targets can share a name key.
  describe('when two targets share a name key', () => {
    const option = { name: 'default', providerName: 'claude', eligible: true };
    const twins: TrackRebindInput['targets'] = [
      { key: 'dev-builder', name: 'Developer', familySlug: 'builder', configs: [option] },
      { key: 'dev-other', name: 'developer', familySlug: 'other', configs: [option] },
    ];
    const live = {
      targets: twins,
      profiles: [
        { id: 'builder', name: 'Builder', familySlug: 'builder' },
        { id: 'other', name: 'Other', familySlug: 'other' },
        { id: 'upper', name: 'Developer', familySlug: null },
        { id: 'lower', name: 'developer', familySlug: null },
      ],
      configs: ['builder', 'other', 'upper', 'lower'].map((profileId) => ({
        id: `${profileId}-default`,
        profileId,
        name: 'default',
        providerId: 'claude-id',
      })),
    };
    const row = (id: string, profileId: string) => ({
      ...agent(profileId, `${profileId}-default`),
      id,
    });
    const bound = (agentId: string, profileKey: string) => ({
      agentId,
      profileKey,
      configName: 'default',
      clearOverrides: false,
    });

    it('keeps the target that the family selected, for agents and for team links', () => {
      const result = plan({
        ...live,
        agents: [row('a-builder', 'builder'), row('a-other', 'other')],
        teams: [
          {
            id: 'team-1',
            profileIds: ['builder', 'other'],
            profileConfigSelections: [{ profileId: 'builder', configIds: ['builder-default'] }],
          },
        ],
      });

      expect(result).toEqual({
        agents: [bound('a-builder', 'dev-builder'), bound('a-other', 'dev-other')],
        teams: [
          {
            teamId: 'team-1',
            links: [
              { profileKey: 'dev-builder', configNames: ['default'] },
              { profileKey: 'dev-other', configNames: null },
            ],
          },
        ],
        unmatched: [],
      });
    });

    it('selects the target with the exact profile name', () => {
      const result = plan({ ...live, agents: [row('a-upper', 'upper'), row('a-lower', 'lower')] });

      expect(result.agents).toEqual([
        bound('a-upper', 'dev-builder'),
        bound('a-lower', 'dev-other'),
      ]);
    });

    it('resolves each target key to its own created profile', () => {
      const created = new Map(
        ['p-builder', 'p-other'].map((profileId) => [
          buildProviderConfigLookupKey(profileId, 'default'),
          `${profileId}-config`,
        ]),
      );

      const resolved = resolveTrackRebindIds(
        {
          agents: [bound('a-builder', 'dev-builder'), bound('a-other', 'dev-other')],
          teams: [
            {
              teamId: 'team-1',
              links: [
                { profileKey: 'dev-builder', configNames: ['default'] },
                { profileKey: 'dev-other', configNames: null },
              ],
            },
          ],
          unmatched: [],
        },
        {
          profileIdMap: { 'dev-builder': 'p-builder', 'dev-other': 'p-other' },
          configLookupMap: created,
          selectionEligibleConfigLookupMap: created,
        },
      );

      expect(resolved).toEqual({
        agents: [
          {
            agentId: 'a-builder',
            update: { profileId: 'p-builder', providerConfigId: 'p-builder-config' },
          },
          {
            agentId: 'a-other',
            update: { profileId: 'p-other', providerConfigId: 'p-other-config' },
          },
        ],
        teams: [
          {
            teamId: 'team-1',
            profileIds: ['p-builder', 'p-other'],
            profileConfigSelections: [{ profileId: 'p-builder', configIds: ['p-builder-config'] }],
          },
        ],
      });
    });
  });
});
