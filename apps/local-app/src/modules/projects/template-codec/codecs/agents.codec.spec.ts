import { ImportContext } from '../import-context';
import type { CodecApplyRuntime } from '../template-section-codec';
import { agentsCodec, buildExportAgents } from './agents.codec';
import { createMockAgent } from '../../../../../test/factories/agent';

// The codec creates the dictionary used for same-name matches, so its output verifies key safety.
it('maps an agent named __proto__ to its persisted ID', async () => {
  const ctx = new ImportContext({
    selectedProfilesByFamily: {
      profilesToCreate: [],
      agentProfileMap: new Map(),
      profileNameRemapMap: new Map(),
      providerSubstitutions: new Map(),
    },
    profileIdMap: { 'source-profile': 'new-profile' },
    selectionEligibleConfigLookupMap: new Map([['new-profile:default', 'config-id']]),
  });
  const createAgent = jest.fn().mockResolvedValue({ id: 'new-agent' });
  const rt: CodecApplyRuntime = {
    projectId: 'project',
    storage: { createAgent } as unknown as CodecApplyRuntime['storage'],
  };

  await agentsCodec.apply(
    [
      {
        name: '__proto__',
        profileId: 'source-profile',
        providerConfigName: 'default',
        isProjectOwner: false,
      },
    ],
    ctx,
    'replace',
    rt,
  );

  expect(Object.entries(ctx.get('agentNameToId'))).toEqual([['__proto__', 'new-agent']]);
});

// The codec boundary can reproduce a missing persisted option with another option still available.
it('refuses to substitute an option for a preserved agent when the planned option cannot be bound', async () => {
  const ctx = new ImportContext({
    selectedProfilesByFamily: {
      profilesToCreate: [],
      agentProfileMap: new Map([['worker', 'source-profile']]),
      profileNameRemapMap: new Map(),
      providerSubstitutions: new Map(),
    },
    profileIdMap: { 'source-profile': 'new-profile' },
    selectionEligibleConfigLookupMap: new Map([['new-profile:alternative', 'alternate-id']]),
  });
  const createAgent = jest.fn().mockResolvedValue({ id: 'new-agent' });
  const rt: CodecApplyRuntime = {
    projectId: 'project',
    storage: { createAgent } as unknown as CodecApplyRuntime['storage'],
    applyPreservedRoster: true,
  };

  await expect(
    agentsCodec.apply(
      [
        {
          id: 'planned-agent',
          name: 'Worker',
          profileId: 'source-profile',
          providerConfigName: 'planned-option',
          isProjectOwner: false,
        },
      ],
      ctx,
      'replace',
      rt,
    ),
  ).rejects.toThrow('No provider config available for agent Worker');
  expect(createAgent).not.toHaveBeenCalled();
});

// The disabled state is a temporary user setting and must not travel in templates.
it('exports a disabled agent without the disabled field', () => {
  const agent = createMockAgent({ disabled: true });

  const [exported] = buildExportAgents({ items: [agent] }, new Map());

  expect(exported).not.toHaveProperty('disabled');
});
