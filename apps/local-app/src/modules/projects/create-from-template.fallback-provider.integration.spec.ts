/**
 * Create from the bundled `teams-dev` template with Copilot selected and Claude installed.
 *
 * Layer: backend-integration. One app boot with real SQLite runs the real setup-preview and
 * create routes, and the request body comes from the real wizard functions
 * (`initialWizardConfigState` -> `buildConfigEmission`), as the create wizard sends it. This
 * layer is used because the e2e Jest project cannot load the `.tsx` wizard modules, and it keeps
 * one source of truth for the body without a stored fixture.
 */
import { ExportSchema } from '@devchain/shared';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { familyVariantTemplate } from '../../../test/helpers/family-variant-template';
import { createApiTestApp, type ApiTestApp } from '../../common/test/api-test-app';
import {
  buildConfigEmission,
  buildSetupStep,
  initialWizardConfigState,
  wizardConfigStateFor,
  type WizardConfigState,
} from '../../ui/components/project/wizard/useWizardConfig';
import type { SetupPreviewResponse } from '../../ui/pages/projects/lib/project-contracts';

function setupCanProceed(preview: SetupPreviewResponse, state: WizardConfigState) {
  return buildSetupStep({
    preview,
    state,
    handlers: {
      onSelectedProvidersChange: jest.fn(),
      onAgentRowChange: jest.fn(),
      onApplyPreset: jest.fn(),
      onTeamStateChange: jest.fn(),
      onResetSetup: jest.fn(),
    },
    Review: () => null,
    backend: 'home',
  }).canProceed;
}

describe('create from teams-dev with only Copilot selected', () => {
  let api: ApiTestApp;

  beforeAll(async () => {
    api = await createApiTestApp();
  });

  afterAll(async () => {
    await api.close();
  });

  async function post<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
    const res = await api.app.inject({ method: 'POST', url, payload: payload as object });
    return { status: res.statusCode, body: JSON.parse(res.payload) as T };
  }

  it('creates the agents on Copilot and keeps the team-only profile on installed Claude', async () => {
    expect((await post('/api/providers', { name: 'copilot' })).status).toBe(201);
    expect((await post('/api/providers', { name: 'claude' })).status).toBe(201);

    const preview = await post<SetupPreviewResponse>('/api/projects/setup-preview', {
      slug: 'teams-dev',
    });
    expect(preview.status).toBe(200);
    const state = wizardConfigStateFor(preview.body, ['copilot']);
    const emission = buildConfigEmission(preview.body, state);
    expect(setupCanProceed(preview.body, state)).toBe(true);
    expect(emission.selectedProviderNames).toEqual(['copilot']);
    expect(emission.familyProviderMappings).toBeUndefined();

    const created = await post<{
      success: boolean;
      project?: { id: string };
      providerMappingRequired?: unknown;
    }>('/api/projects/from-template', {
      name: 'Copilot only',
      rootPath: api.rootDir,
      templateId: 'teams-dev',
      ...emission,
    });
    expect(created.status).toBe(201);
    expect(created.body.success).toBe(true);
    expect(created.body.providerMappingRequired).toBeUndefined();

    const exported = await api.app.inject({
      method: 'GET',
      url: `/api/projects/${created.body.project!.id}/export`,
    });
    expect(exported.statusCode).toBe(200);
    const project = ExportSchema.parse(exported.json());
    const redTeamProfile = project.profiles.find(({ name }) => name === 'Red-Team Architect');
    expect(redTeamProfile).toMatchObject({
      provider: { name: 'claude' },
      providerConfigs: expect.arrayContaining([
        expect.objectContaining({ providerName: 'claude' }),
      ]),
    });
    expect(redTeamProfile?.providerConfigs?.map(({ providerName }) => providerName)).not.toContain(
      'codex',
    );

    const configProvider = (profileName: string, configName: string) =>
      project.profiles
        .find((profile) => profile.name === profileName)
        ?.providerConfigs?.find((config) => config.name === configName)?.providerName;
    const profileNameById = new Map(
      (preview.body.payload.profiles ?? []).map((profile) => [profile.id, profile.name]),
    );
    const templateProfileOf = (agentName: string) => {
      const agent = preview.body.payload.agents?.find((a) => a.name === agentName);
      return profileNameById.get(agent?.profileId ?? '') ?? '';
    };

    expect(project.agents.map((agent) => agent.name).sort()).toEqual([
      'Architect',
      'Brainstormer',
      'Code Reviewer',
      'Epic Manager',
    ]);
    for (const agent of project.agents) {
      expect({
        agent: agent.name,
        provider: configProvider(templateProfileOf(agent.name), agent.providerConfigName ?? ''),
      }).toEqual({ agent: agent.name, provider: 'copilot' });
    }
    expect(
      project.agents.find((agent) => agent.name === 'Epic Manager')?.modelOverride ?? null,
    ).toBeNull();

    const builders = project.teams?.find((team) => team.name === 'Builders');
    expect(builders?.profileNames).toContain('Coder');
    const coderConfigs =
      builders?.profileSelections?.find((selection) => selection.profileName === 'Coder')
        ?.configNames ?? [];
    expect(coderConfigs).toContain('copilot');
    expect(coderConfigs.map((name) => configProvider('Coder', name))).toEqual(
      coderConfigs.map(() => 'copilot'),
    );
  });
});

// Real preview, wizard emission, and persisted profiles exercise both HTTP consumers of the plan.
describe('create and replace using the wizard family selection', () => {
  it.each([
    {
      label: 'only the Codex substitute selected',
      providers: ['codex', 'copilot'],
      selection: ['codex'],
      referencedHasCopilot: false,
      expectedProfile: 'Worker Z Codex',
      expectedProvider: 'codex',
      expectedMapping: undefined,
    },
    {
      label: 'both substitute variants selected at first open',
      providers: ['codex', 'copilot'],
      selection: undefined,
      referencedHasCopilot: false,
      expectedProfile: 'Worker A Copilot',
      expectedProvider: 'copilot',
      expectedMapping: { builders: 'copilot' },
    },
    {
      label: 'the referenced variant still offers selected Copilot',
      providers: ['claude', 'codex', 'copilot'],
      selection: ['codex', 'copilot'],
      referencedHasCopilot: true,
      expectedProfile: 'Worker Claude',
      expectedProvider: 'copilot',
      expectedMapping: undefined,
    },
  ])(
    'saves the variant shown in the wizard with $label',
    async ({
      providers,
      selection,
      referencedHasCopilot,
      expectedProfile,
      expectedProvider,
      expectedMapping,
    }) => {
      const api = await createApiTestApp();
      try {
        for (const name of providers) await api.storage.createProvider({ name });
        const content = familyVariantTemplate(referencedHasCopilot);
        const previewResponse = await api.app.inject({
          method: 'POST',
          url: '/api/projects/setup-preview',
          payload: { rawContent: content },
        });
        const preview = previewResponse.json<SetupPreviewResponse>();
        const state = selection
          ? wizardConfigStateFor(preview, selection)
          : initialWizardConfigState(preview);
        const emission = buildConfigEmission(preview, state);
        expect(setupCanProceed(preview, state)).toBe(true);
        expect(
          preview.payload.profiles.find(({ id }) => id === state.agentRows.worker.profileId)?.name,
        ).toBe(expectedProfile);
        expect(emission.familyProviderMappings).toEqual(expectedMapping);

        const templatePath = join(api.rootDir, 'variants.json');
        await writeFile(
          templatePath,
          JSON.stringify({ _manifest: { name: 'Variants' }, ...content }),
        );
        const create = await api.app.inject({
          method: 'POST',
          url: '/api/projects/from-template',
          payload: { name: 'Wizard create', rootPath: api.rootDir, templatePath, ...emission },
        });
        expect(create.statusCode).toBe(201);
        const created = create.json<{ success: true; project: { id: string } }>();
        expect(created.success).toBe(true);

        const target = await api.storage.createProject({
          name: 'Wizard import',
          rootPath: api.rootDir,
          description: null,
          isTemplate: false,
        });
        const replacement = await api.app.inject({
          method: 'POST',
          url: `/api/projects/${target.id}/import`,
          payload: { ...preview.payload, ...emission },
        });
        expect(replacement.json()).toMatchObject({ success: true });
        for (const projectId of [created.project.id, target.id]) {
          const agent = await api.storage.getAgentByName(projectId, 'Worker', 'main');
          expect(await api.storage.getAgentProfile(agent.profileId)).toMatchObject({
            name: expectedProfile,
          });
          const config = await api.storage.getProfileProviderConfig(agent.providerConfigId);
          expect(await api.storage.getProvider(config.providerId)).toMatchObject({
            name: expectedProvider,
          });
          expect(agent).toMatchObject({ modelOverride: null, effortOverride: null });
        }
      } finally {
        await api.close();
      }
    },
  );
});
