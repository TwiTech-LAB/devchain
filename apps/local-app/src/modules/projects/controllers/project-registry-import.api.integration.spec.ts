import { ExportSchema } from '@devchain/shared';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PROJECT_STATUSES } from '../../../common/constants/project-statuses';
import { createApiTestApp, type ApiTestApp } from '../../../common/test/api-test-app';
import { TemplateCacheService } from '../../registry/services/template-cache.service';
import { UnifiedTemplateService } from '../../registry/services/unified-template.service';
import { writeRawSettingValue } from '../../settings/local/project-settings-slices';
import { SettingsService } from '../../settings/services/settings.service';
import { TeamsService } from '../../teams/services/teams.service';
import type { CreateFromRegistryResult } from '../services/project-registry-import.service';

const slug = 'registry-create-precheck';
const version = '1.0.0';
const projectName = 'Registry Precheck';
const importedStatus = { label: 'Template Ready', color: '#33aaff', position: 0 };
const template = {
  statuses: [importedStatus],
  prompts: [{ title: 'Start here', content: 'Start the project', tags: ['type:system'] }],
  projectSettings: {
    autoCleanStatusLabels: [importedStatus.label],
    initialPromptTitle: 'Start here',
  },
};
const defaultProfileId = '11111111-1111-4111-8111-111111111111';
const coderTemplate = {
  profiles: [
    {
      id: defaultProfileId,
      name: 'Coder Claude',
      provider: { name: 'claude' },
      familySlug: 'coder',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Coder Codex',
      provider: { name: 'codex' },
      familySlug: 'coder',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Coder Copilot',
      provider: { name: 'copilot' },
      familySlug: 'coder',
    },
  ],
  agents: [
    {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Coder',
      profileId: defaultProfileId,
    },
  ],
};

// Real cache reads, HTTP injection, and SQLite writes exercise template selection and persistence.
describe('Template project creation API', () => {
  let api: ApiTestApp;

  beforeEach(async () => {
    api = await createApiTestApp();
  });

  afterEach(async () => {
    await api?.close();
  });

  function cached(content: Record<string, unknown>) {
    return api.app.get(TemplateCacheService).saveTemplate(slug, version, content, {
      cachedAt: '2026-01-01T00:00:00.000Z',
      checksum: 'checksum',
      size: JSON.stringify(content).length,
    });
  }

  function createProject() {
    return api.app.inject({
      method: 'POST',
      url: '/api/projects/from-registry',
      payload: { slug, version, projectName, rootPath: api.rootDir },
    });
  }

  function createTeamsDevProject() {
    return api.app.inject({
      method: 'POST',
      url: '/api/projects/from-template',
      payload: { name: 'Teams Dev', rootPath: api.rootDir, templateId: 'teams-dev' },
    });
  }

  function projects() {
    return api.sqlite.prepare('SELECT id FROM projects WHERE name = ?').all(projectName);
  }

  async function createFileProject(
    content: Record<string, unknown>,
    selectedProviderNames?: string[],
  ) {
    const templatePath = join(api.rootDir, 'family.json');
    await writeFile(templatePath, JSON.stringify({ ...content, _manifest: { name: 'Family' } }));
    return api.app.inject({
      method: 'POST',
      url: '/api/projects/from-template',
      payload: { name: 'File project', rootPath: api.rootDir, templatePath, selectedProviderNames },
    });
  }

  function setupPreview(content: Record<string, unknown>) {
    return api.app.inject({
      method: 'POST',
      url: '/api/projects/setup-preview',
      payload: { rawContent: content },
    });
  }

  function createImportTarget() {
    return api.storage.createProject({
      name: 'Import target',
      rootPath: api.rootDir,
      description: null,
      isTemplate: false,
    });
  }

  function importTemplate(projectId: string, content: Record<string, unknown>, dryRun = false) {
    return api.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/import?dryRun=${dryRun}`,
      payload: content,
    });
  }

  async function exportProject(projectId: string) {
    const response = await api.app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/export`,
    });
    expect(response.statusCode).toBe(200);
    return ExportSchema.parse(response.json());
  }

  async function expectCoderBinding(projectId: string, profileName: string, providerName: string) {
    const { items } = await api.storage.listAgents(projectId, 'main');
    expect(items.map(({ name }) => name)).toEqual(['Coder']);
    const agent = items[0];
    expect(await api.storage.getAgentProfile(agent.profileId)).toMatchObject({ name: profileName });
    const config = await api.storage.getProfileProviderConfig(agent.providerConfigId);
    expect(await api.storage.getProvider(config.providerId)).toMatchObject({ name: providerName });
    return config;
  }

  it('creates only the cached statuses and records the requested registry source without a manifest', async () => {
    const settings = api.app.get(SettingsService);
    const registryUrl = 'https://registry.example';
    await settings.setRegistryConfig({ url: registryUrl });
    await cached(template);

    const created = await createProject();

    expect(created.statusCode).toBe(201);
    const { project, imported } = created.json<CreateFromRegistryResult>();
    expect(imported.statuses).toBe(1);
    const { items } = await api.storage.listStatuses(project.id);
    expect(items).toEqual([expect.objectContaining(importedStatus)]);
    expect(settings.getProjectTemplateMetadata(project.id)).toMatchObject({
      source: 'registry',
      templateSlug: slug,
      installedVersion: version,
      registryUrl,
    });
  });

  it.each([
    { kind: 'omitted', content: {} },
    { kind: 'empty', content: { statuses: [] } },
  ])(
    'uses the default statuses on both create routes when statuses are $kind',
    async ({ content }) => {
      const projectSettings = { autoCleanStatusLabels: ['Done'] };
      await cached({ ...content, projectSettings });
      const templatePath = join(api.rootDir, 'empty-statuses.json');
      await writeFile(
        templatePath,
        JSON.stringify({ ...content, projectSettings, _manifest: { name: 'Empty statuses' } }),
      );

      const registry = await createProject();
      const file = await api.app.inject({
        method: 'POST',
        url: '/api/projects/from-template',
        payload: { name: 'File project', rootPath: api.rootDir, templatePath },
      });

      const settings = api.app.get(SettingsService);
      for (const response of [registry, file]) {
        expect(response.statusCode).toBe(201);
        const { project, imported } =
          response.json<Pick<CreateFromRegistryResult, 'project' | 'imported'>>();
        expect(imported.statuses).toBe(0);
        const { items } = await api.storage.listStatuses(project.id);
        expect(items.map(({ label, color, position }) => ({ label, color, position }))).toEqual(
          DEFAULT_PROJECT_STATUSES,
        );
        const done = items.find(({ label }) => label === 'Done');
        expect(settings.getAutoCleanStatusIds(project.id)).toEqual([done?.id]);
      }
      const { project: fileProject } = file.json<Pick<CreateFromRegistryResult, 'project'>>();
      expect(settings.getProjectTemplateMetadata(fileProject.id)).toMatchObject({
        templateSlug: 'empty-statuses',
        source: 'file',
      });
    },
  );

  it('names only providers that unblock a family and creates the project after installation', async () => {
    await api.storage.createProvider({ name: 'codex' });
    const [claude, codex, copilot] = coderTemplate.profiles;
    await cached({
      profiles: [
        { ...claude, familySlug: 'builders' },
        { ...codex, familySlug: 'builders' },
        { ...copilot, familySlug: 'editors' },
      ],
      agents: [
        { name: 'Builder', profileId: claude.id },
        { name: 'Editor', profileId: copilot.id },
      ],
    });

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json().message).toBe('Install a provider for editors: copilot.');
    expect(projects()).toEqual([]);

    await api.storage.createProvider({ name: 'copilot' });
    const retry = await createProject();

    expect(retry.statusCode).toBe(201);
    expect(retry.json<CreateFromRegistryResult>().imported.agents).toBe(2);
  });

  describe.each([
    { order: 'referenced variant first', indices: [0, 2, 1] },
    { order: 'referenced variant second', indices: [2, 0, 1] },
  ])('family readiness with the $order', ({ indices }) => {
    const profiles = indices.map((index) => coderTemplate.profiles[index]);
    const content = { ...coderTemplate, profiles };

    it('requires a mapping on create and import preview when two other variants are installed', async () => {
      await api.storage.createProvider({ name: 'copilot' });
      await api.storage.createProvider({ name: 'codex' });
      await cached(content);
      const existing = await createImportTarget();

      const registry = await createProject();
      const file = await createFileProject(content);
      const preview = await setupPreview(content);
      const dryRun = await api.app.inject({
        method: 'POST',
        url: `/api/projects/${existing.id}/import?dryRun=true`,
        payload: content,
      });

      const choice = {
        familySlug: 'coder',
        defaultProvider: 'claude',
        defaultProviderAvailable: false,
        availableProviders: ['codex', 'copilot'],
        hasAlternatives: true,
      };
      expect(registry.statusCode).toBe(400);
      expect(registry.json().message).toMatch(/coder.*Projects page/);
      expect(file.statusCode).toBe(400);
      expect(file.json()).toMatchObject({
        success: false,
        providerMappingRequired: { canImport: true, familyAlternatives: [choice] },
      });
      expect(preview.json()).toMatchObject({ familyAlternatives: [choice] });
      expect(dryRun.statusCode).toBe(400);
      expect(dryRun.json()).toMatchObject({
        dryRun: true,
        mutationStarted: false,
        readiness: {
          ready: false,
          issues: [expect.objectContaining({ code: 'provider_mapping_required' })],
        },
        providerMappingRequired: { canImport: true, familyAlternatives: [choice] },
      });
      expect(api.sqlite.prepare('SELECT name FROM projects').all()).toEqual([
        { name: 'Import target' },
      ]);
      expect((await api.storage.listAgents(existing.id, 'main')).items).toEqual([]);
    });

    it('keeps the referenced variant and its installed Copilot binding', async () => {
      await api.storage.createProvider({ name: 'copilot' });
      await api.storage.createProvider({ name: 'codex' });
      const bound = {
        profiles: profiles.map((profile) =>
          profile.id === defaultProfileId
            ? {
                ...profile,
                providerConfigs: [
                  { name: 'Codex configuration', providerName: 'codex' },
                  { name: 'Copilot configuration', providerName: 'copilot' },
                ],
              }
            : profile,
        ),
        agents: [{ ...coderTemplate.agents[0], providerConfigName: 'Copilot configuration' }],
      };
      await cached(bound);

      const registry = await createProject();
      const file = await createFileProject(bound);
      const preview = await setupPreview(bound);

      expect(preview.json()).toMatchObject({
        familyAlternatives: [{ defaultProvider: 'copilot', defaultProviderAvailable: true }],
      });
      for (const response of [registry, file]) {
        expect(response.statusCode).toBe(201);
        const { project } = response.json<Pick<CreateFromRegistryResult, 'project'>>();
        const config = await expectCoderBinding(project.id, 'Coder Claude', 'copilot');
        expect(config.name).toBe('Copilot configuration');
      }
    });

    it.each([
      { agentShape: 'agent ID present', agents: coderTemplate.agents },
      { agentShape: 'agent ID omitted', agents: [{ name: 'Coder', profileId: defaultProfileId }] },
    ])(
      'uses the only installed substitute on create and import with $agentShape',
      async ({ agents }) => {
        await api.storage.createProvider({ name: 'copilot' });
        const substitute = { ...content, agents };
        await cached(substitute);
        const existing = await createImportTarget();

        const registry = await createProject();
        const file = await createFileProject(substitute);
        const preview = await setupPreview(substitute);
        const imported = await api.app.inject({
          method: 'POST',
          url: `/api/projects/${existing.id}/import`,
          payload: substitute,
        });

        expect(preview.json()).toMatchObject({
          familyAlternatives: [
            {
              defaultProviderAvailable: true,
              availableProviders: ['copilot'],
            },
          ],
        });
        for (const response of [registry, file]) {
          expect(response.statusCode).toBe(201);
          const { project } = response.json<Pick<CreateFromRegistryResult, 'project'>>();
          await expectCoderBinding(project.id, 'Coder Copilot', 'copilot');
        }
        expect(imported.json()).toMatchObject({ success: true });
        await expectCoderBinding(existing.id, 'Coder Copilot', 'copilot');
      },
    );
  });

  it('accepts the previewed mixed-case family in the mapping on create and import', async () => {
    await api.storage.createProvider({ name: 'copilot' });
    await api.storage.createProvider({ name: 'codex' });
    const content = {
      ...coderTemplate,
      profiles: coderTemplate.profiles.map((profile) => ({ ...profile, familySlug: 'Engineers' })),
    };
    const existing = await createImportTarget();

    const preview = await setupPreview(content);
    const familyProviderMappings = { [preview.json().familyAlternatives[0].familySlug]: 'codex' };
    const templatePath = join(api.rootDir, 'family.json');
    await writeFile(templatePath, JSON.stringify({ ...content, _manifest: { name: 'Family' } }));
    const file = await api.app.inject({
      method: 'POST',
      url: '/api/projects/from-template',
      payload: {
        name: 'File project',
        rootPath: api.rootDir,
        templatePath,
        familyProviderMappings,
      },
    });
    const dryRun = await importTemplate(existing.id, { ...content, familyProviderMappings }, true);

    expect(familyProviderMappings).toEqual({ Engineers: 'codex' });
    expect(file.statusCode).toBe(201);
    await expectCoderBinding(file.json().project.id, 'Coder Codex', 'codex');
    expect(dryRun.json()).toMatchObject({ dryRun: true, readiness: { ready: true } });
  });

  it('refuses creation when no family provider is installed', async () => {
    await cached(coderTemplate);

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json().message).toMatch(/install.*claude.*codex.*copilot/i);
    expect(projects()).toEqual([]);
  });

  it.each([
    { combination: 'Claude and Copilot', providers: ['claude', 'copilot'] },
    { combination: 'Codex and Copilot', providers: ['codex', 'copilot'] },
    { combination: 'Codex only', providers: ['codex'] },
  ])('creates and round-trips the shipped teams-dev with $combination', async ({ providers }) => {
    for (const name of providers) await api.storage.createProvider({ name });
    const { content } = api.app.get(UnifiedTemplateService).getBundledTemplate('teams-dev');
    await cached(content);

    const preview = await setupPreview(content);
    const registry = await createProject();
    const file = await createTeamsDevProject();

    expect(preview.json().familyAlternatives).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ familySlug: 'architect', defaultProviderAvailable: true }),
      ]),
    );
    for (const response of [registry, file]) {
      expect(response.statusCode).toBe(201);
      const { project, imported } =
        response.json<Pick<CreateFromRegistryResult, 'project' | 'imported'>>();
      expect(imported.agents).toBe(4);
      const exported = await exportProject(project.id);
      expect(exported.agents).toHaveLength(4);
      expect(
        exported.profiles.find(({ name }) => name === 'Red-Team Architect')?.provider.name,
      ).toBe(providers[0]);
      const dryRun = await importTemplate(project.id, exported, true);
      expect(dryRun.json()).toMatchObject({ dryRun: true, readiness: { ready: true } });
    }
  });

  it('refuses both shipped teams-dev create routes with only Copilot installed', async () => {
    await api.storage.createProvider({ name: 'copilot' });
    const { content } = api.app.get(UnifiedTemplateService).getBundledTemplate('teams-dev');
    await cached(content);

    const registry = await createProject();
    const file = await createTeamsDevProject();

    for (const response of [registry, file]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        message: expect.stringMatching(/Red-Team Architect.*claude.*codex/),
        details: {
          profiles: [{ profileName: 'Red-Team Architect', missingProviders: ['claude', 'codex'] }],
        },
      });
    }
    expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([]);
  });

  it('refuses before create or replace writes when only a team uses the unavailable family', async () => {
    await api.storage.createProvider({ name: 'copilot' });
    const agentProfile = coderTemplate.profiles[2];
    const reviewProfile = {
      id: defaultProfileId,
      name: 'Team Reviewer',
      familySlug: 'review',
      provider: { name: 'claude' },
      providerConfigs: [{ name: 'Reviewer Claude', providerName: 'claude' }],
    };
    const content = {
      statuses: [importedStatus],
      profiles: [agentProfile, reviewProfile],
      agents: [{ name: 'Coder', profileId: agentProfile.id }],
      teams: [
        { name: 'Review Team', memberAgentNames: ['Coder'], profileNames: [reviewProfile.name] },
      ],
    };
    const existing = await createImportTarget();
    const originalStatuses = await api.storage.listStatuses(existing.id);

    const file = await createFileProject(content);
    const dryRun = await importTemplate(existing.id, content, true);
    const replacement = await importTemplate(existing.id, content);

    expect(file.statusCode).toBe(400);
    expect(file.json().message).toMatch(/Team Reviewer.*claude/);
    const expectedReport = {
      success: false,
      mutationStarted: false,
      readiness: {
        ready: false,
        issues: [
          {
            code: 'selected_profiles_unavailable',
            details: {
              providerNames: ['claude'],
              profiles: [{ profileName: reviewProfile.name, missingProviders: ['claude'] }],
            },
          },
        ],
      },
    };
    expect(dryRun.statusCode).toBe(201);
    expect(dryRun.json()).toMatchObject({ dryRun: true, ...expectedReport });
    expect(replacement.json()).toMatchObject(expectedReport);
    expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([{ id: existing.id }]);
    expect(await api.storage.listStatuses(existing.id)).toEqual(originalStatuses);
    expect((await api.storage.listAgentProfiles({ projectId: existing.id })).items).toEqual([]);
  });

  it.each([
    { setup: 'no providers installed', installed: [], legacyProvider: 'claude' },
    { setup: 'another provider installed', installed: ['copilot'], legacyProvider: 'claude' },
    { setup: 'the legacy provider installed', installed: ['copilot'], legacyProvider: 'copilot' },
  ])(
    'refuses unreferenced profiles with only missing config providers with $setup',
    async ({ installed, legacyProvider }) => {
      for (const name of installed) await api.storage.createProvider({ name });
      const content = {
        profiles: [
          {
            id: defaultProfileId,
            name: 'Standalone Reviewer',
            provider: { name: legacyProvider },
            providerConfigs: [{ name: 'Claude config', providerName: 'claude' }],
          },
          {
            id: coderTemplate.profiles[1].id,
            name: 'Standalone Planner',
            provider: { name: 'codex' },
            providerConfigs: [{ name: 'Codex config', providerName: 'codex' }],
          },
        ],
      };

      const file = await createFileProject(content);

      expect(file.statusCode).toBe(400);
      expect(file.json().message).toMatch(/Standalone Reviewer.*claude.*Standalone Planner.*codex/);
      expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([]);

      const existing = await createImportTarget();
      const dryRun = await importTemplate(existing.id, content, true);
      expect(dryRun.json()).toMatchObject({
        dryRun: true,
        mutationStarted: false,
        readiness: {
          ready: false,
          issues: [
            {
              code: 'selected_profiles_unavailable',
              details: {
                profiles: [
                  { profileName: 'Standalone Reviewer', missingProviders: ['claude'] },
                  { profileName: 'Standalone Planner', missingProviders: ['codex'] },
                ],
              },
            },
          ],
        },
      });
    },
  );

  it('gives a legacy profile with a missing provider a usable default config', async () => {
    await api.storage.createProvider({ name: 'copilot' });
    const content = {
      profiles: [{ id: defaultProfileId, name: 'Legacy Coder', provider: { name: 'claude' } }],
      agents: [{ name: 'Coder', profileId: defaultProfileId }],
    };

    const created = await createFileProject(content);

    expect(created.statusCode).toBe(201);
    const { project } = created.json<Pick<CreateFromRegistryResult, 'project'>>();
    const exported = await exportProject(project.id);
    expect(exported.profiles).toMatchObject([
      {
        name: 'Legacy Coder',
        provider: { name: 'copilot' },
        providerConfigs: [{ name: 'default', providerName: 'copilot' }],
      },
    ]);
    expect(exported.agents).toMatchObject([{ name: 'Coder', providerConfigName: 'default' }]);
  });

  describe('legacy family fallback', () => {
    const [claude, codex, copilot] = coderTemplate.profiles;
    const lead = { ...codex, name: 'Lead profile', familySlug: null };
    const staffA = { ...claude, name: 'Staff A', familySlug: 'staff' };
    const staffB = { ...copilot, name: 'Staff B', familySlug: 'staff' };
    const starter = { profiles: [lead], agents: [{ name: 'Existing', profileId: lead.id }] };

    function staffTemplate(staff: Array<typeof staffA>, teamProfile: string) {
      return {
        profiles: [lead, ...staff],
        agents: [{ name: 'Lead', profileId: lead.id }],
        teams: [{ name: 'Staff', memberAgentNames: ['Lead'], profileNames: [teamProfile] }],
      };
    }

    async function expectStoredStaff(projectId: string) {
      const exported = await exportProject(projectId);
      expect(exported.agents.map(({ name }) => name)).toEqual(['Lead']);
      expect(exported.profiles.filter(({ familySlug }) => familySlug === 'staff')).toMatchObject([
        {
          name: 'Staff A',
          providerConfigs: [{ name: 'default', providerName: 'codex' }],
        },
      ]);
      expect(exported.teams).toMatchObject([{ name: 'Staff', profileNames: ['Staff A'] }]);
    }

    beforeEach(async () => {
      await api.storage.createProvider({ name: 'codex' });
    });

    it.each([
      { staff: [staffA, staffB], teamProfile: staffA.name, order: 'A then B' },
      { staff: [staffB, staffA], teamProfile: staffA.name, order: 'B then A' },
      { staff: [staffB, staffA], teamProfile: staffB.name, order: 'B then A' },
    ])(
      'replaces with one staff profile for $order and a team naming $teamProfile',
      async ({ staff, teamProfile }) => {
        const existing = await createImportTarget();
        expect((await importTemplate(existing.id, starter)).statusCode).toBe(201);
        const content = staffTemplate(staff, teamProfile);

        const preview = await importTemplate(existing.id, content, true);
        expect(preview.statusCode).toBe(201);
        expect(preview.json()).toMatchObject({ readiness: { ready: true, issues: [] } });
        expect(
          (await api.storage.listAgents(existing.id, 'main')).items.map(({ name }) => name),
        ).toEqual(['Existing']);

        const replacement = await importTemplate(existing.id, content);
        expect(replacement.statusCode).toBe(201);
        expect(replacement.json()).toMatchObject({ success: true });
        await expectStoredStaff(existing.id);
      },
    );

    it('creates one staff profile and remaps a team naming the other variant', async () => {
      const created = await createFileProject(staffTemplate([staffB, staffA], staffB.name));

      expect(created.statusCode).toBe(201);
      const { project } = created.json<Pick<CreateFromRegistryResult, 'project'>>();
      await expectStoredStaff(project.id);
    });

    // SQLite indexes every non-null family slug, including the empty string.
    const duplicateFamiliesTemplate = {
      profiles: [
        { ...lead, familySlug: '' },
        { ...staffA, familySlug: '', provider: lead.provider },
      ],
    };
    const duplicateFamilyDetails = { familySlugs: [''] };

    it('refuses duplicate stored family slugs before creating a project', async () => {
      const created = await createFileProject(duplicateFamiliesTemplate);

      expect(created.statusCode).toBe(400);
      expect(created.json()).toMatchObject({ details: duplicateFamilyDetails });
      expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([]);
    });

    it('reports duplicate stored family slugs and leaves the target intact', async () => {
      const existing = await createImportTarget();
      expect((await importTemplate(existing.id, starter)).statusCode).toBe(201);
      const issue = {
        code: 'duplicate_profile_families',
        details: duplicateFamilyDetails,
      };

      const preview = await importTemplate(existing.id, duplicateFamiliesTemplate, true);
      const replacement = await importTemplate(existing.id, duplicateFamiliesTemplate);
      expect(preview.statusCode).toBe(201);
      expect(replacement.statusCode).toBe(400);
      for (const response of [preview, replacement]) {
        expect(response.json()).toMatchObject({
          success: false,
          mutationStarted: false,
          readiness: { ready: false, issues: [issue] },
        });
      }
      expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([{ id: existing.id }]);
      expect(
        (await api.storage.listAgents(existing.id, 'main')).items.map(({ name }) => name),
      ).toEqual(['Existing']);
    });
  });

  describe('agent config admission', () => {
    const unavailableId = '55555555-5555-4555-8555-555555555555';
    const profile = {
      id: defaultProfileId,
      name: 'Worker Profile',
      provider: { name: 'claude' },
      providerConfigs: [{ name: 'Claude option', providerName: 'claude' }],
    };
    const worker = { name: 'Worker', profileId: profile.id, providerConfigName: 'Claude option' };
    const selectedProviderNames = ['codex'];

    beforeEach(async () => {
      await api.storage.createProvider({ name: 'claude' });
      await api.storage.createProvider({ name: 'codex' });
    });

    it.each([
      {
        label: 'the only installed config is deselected',
        profile,
        agent: worker,
        message: /Worker.*Worker Profile.*claude/,
        failure: {
          reason: 'no_selectable_config',
          profileId: profile.id,
          profileName: profile.name,
          providerNames: ['claude'],
        },
      },
      {
        label: 'the profile ID matches no stored profile',
        profile,
        agent: { ...worker, profileId: unavailableId },
        message: new RegExp(`Worker.*missing template profile.*${unavailableId}`),
        failure: { reason: 'profile_not_stored', profileId: unavailableId, profileName: null },
      },
      {
        label: 'the agent has no profile ID',
        profile,
        agent: { name: 'Worker' },
        message: /Worker.*needs a template profile/,
        failure: { reason: 'profile_not_stored', profileId: null, profileName: null },
      },
      {
        label: 'the generated default config uses the deselected substitute',
        profile: { ...profile, provider: { name: 'copilot' }, providerConfigs: [] },
        agent: worker,
        message: /Worker.*Worker Profile.*claude/,
        failure: {
          reason: 'no_selectable_config',
          profileId: profile.id,
          profileName: profile.name,
          providerNames: ['claude'],
        },
      },
    ])(
      'refuses create and preserves the replace target when $label',
      async ({ profile: targetProfile, agent, message, failure }) => {
        const existing = await createImportTarget();
        const seed = await importTemplate(existing.id, {
          profiles: [profile],
          agents: [{ ...worker, name: 'Existing' }],
        });
        expect(seed.json()).toMatchObject({ success: true });
        const original = (await api.storage.listAgents(existing.id, 'main')).items;
        expect(original).toEqual([expect.objectContaining({ name: 'Existing' })]);
        const content = { profiles: [targetProfile], agents: [agent] };
        const create = await createFileProject(content, selectedProviderNames);
        const input = { ...content, selectedProviderNames };
        const dryRun = await importTemplate(existing.id, input, true);
        const replacement = await importTemplate(existing.id, input);
        const issue = {
          code: 'agent_binding_unavailable',
          message: expect.stringMatching(message),
          details: { agents: [{ agentName: 'Worker', ...failure }] },
        };

        expect(create.statusCode).toBe(400);
        expect(create.json()).toMatchObject({ message: issue.message, details: issue.details });
        expect(dryRun.statusCode).toBe(201);
        expect(dryRun.json()).toMatchObject({ dryRun: true });
        for (const response of [dryRun, replacement]) {
          expect(response.json()).toMatchObject({
            success: false,
            mutationStarted: false,
            readiness: { ready: false, issues: [issue] },
          });
        }
        expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([{ id: existing.id }]);
        expect((await api.storage.listAgents(existing.id, 'main')).items).toEqual(original);
      },
    );

    it.each([
      {
        label: 'the named option is deselected and another install is selected',
        profile: {
          ...profile,
          providerConfigs: [
            ...profile.providerConfigs,
            { name: 'Codex option', providerName: 'codex' },
          ],
        },
        expectedConfig: 'Codex option',
        storedProviders: ['claude', 'codex'],
      },
      {
        label: 'the selected legacy provider gets a default config',
        profile: { ...profile, provider: { name: 'codex' }, providerConfigs: [] },
        expectedConfig: 'default',
        storedProviders: ['codex'],
      },
    ])(
      'binds the agent when $label',
      async ({ profile: targetProfile, expectedConfig, storedProviders }) => {
        const content = { profiles: [targetProfile], agents: [worker] };
        const created = await createFileProject(content, selectedProviderNames);
        expect(created.statusCode).toBe(201);
        const { project } = created.json<Pick<CreateFromRegistryResult, 'project'>>();

        const existing = await createImportTarget();
        const replaced = await importTemplate(existing.id, { ...content, selectedProviderNames });
        expect(replaced.json()).toMatchObject({ success: true });

        for (const projectId of [project.id, existing.id]) {
          const exported = await exportProject(projectId);
          expect(exported.agents).toMatchObject([
            { name: 'Worker', providerConfigName: expectedConfig },
          ]);
          expect(
            exported.profiles[0].providerConfigs?.map(({ providerName }) => providerName),
          ).toEqual(storedProviders);
        }
      },
    );
  });

  describe('ambiguous profile option names', () => {
    const [claude, codex, copilot] = coderTemplate.profiles;
    const substitute = {
      ...copilot,
      providerConfigs: [
        { name: 'Standard', providerName: 'copilot' },
        { name: 'standard', providerName: 'codex' },
      ],
    };
    const incoming = {
      profiles: [claude, substitute],
      agents: [{ name: 'Worker', profileId: claude.id }],
    };
    const collision = /Coder Copilot.*"Standard".*"standard"/;
    const issue = { code: 'ambiguous_profile_options', message: expect.stringMatching(collision) };

    beforeEach(async () => {
      await api.storage.createProvider({ name: 'copilot' });
      await api.storage.createProvider({ name: 'codex' });
    });

    it('refuses file and registry create before writing a project', async () => {
      await cached(incoming);
      for (const response of [await createFileProject(incoming), await createProject()]) {
        expect(response.statusCode).toBe(400);
        expect(response.json().message).toMatch(collision);
      }
      expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([]);
    });

    it('reports the same issue in dry-run and replace without deleting the old agent', async () => {
      const project = await createImportTarget();
      const seed = { profiles: [codex], agents: [{ name: 'Existing', profileId: codex.id }] };
      expect((await importTemplate(project.id, seed)).statusCode).toBe(201);
      const before = (await api.storage.listAgents(project.id, 'main')).items;
      for (const dryRun of [true, false]) {
        const response = await importTemplate(project.id, incoming, dryRun);
        expect(response.statusCode).toBe(dryRun ? 201 : 400);
        expect(response.json()).toMatchObject({
          success: false,
          mutationStarted: false,
          readiness: { ready: false, issues: [issue] },
        });
      }
      expect((await api.storage.listAgents(project.id, 'main')).items).toEqual(before);
    });

    it('refuses a collision on a profile that only a team uses', async () => {
      const response = await createFileProject({
        profiles: [{ ...codex, familySlug: null }, substitute],
        agents: [{ name: 'Lead', profileId: codex.id }],
        teams: [{ name: 'Builders', memberAgentNames: ['Lead'], profileNames: [substitute.name] }],
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toMatch(collision);
      expect(api.sqlite.prepare('SELECT id FROM projects').all()).toEqual([]);
    });

    it('refuses an exported collision and reports it once when keeping the current setup', async () => {
      const project = await createImportTarget();
      const profile = await api.storage.createAgentProfile({
        projectId: project.id,
        name: substitute.name,
        familySlug: substitute.familySlug,
      });
      const { items: providers } = await api.storage.listProviders();
      const [config] = await Promise.all(
        substitute.providerConfigs.map((option, position) =>
          api.storage.createProfileProviderConfig({
            profileId: profile.id,
            name: option.name,
            providerId: providers.find(({ name }) => name === option.providerName)!.id,
            options: null,
            env: null,
            position,
          }),
        ),
      );
      const agent = await api.storage.createAgent({
        projectId: project.id,
        name: 'Worker',
        profileId: profile.id,
        providerConfigId: config.id,
      });
      const exported = await exportProject(project.id);
      const kept = await importTemplate(project.id, { ...exported, preserveTeamSetup: {} }, true);
      expect(kept.json().readiness.issues.map(({ code }: { code: string }) => code)).toEqual([
        'preserve_ambiguous_options',
      ]);
      const replaced = await importTemplate(project.id, exported);
      expect(replaced.json()).toMatchObject({
        success: false,
        mutationStarted: false,
        readiness: { ready: false, issues: [issue] },
      });
      expect(await api.storage.getAgent(agent.id)).toMatchObject({ providerConfigId: config.id });
    });

    it('stores the named option and its provider on create and replace when names are unique', async () => {
      const unique = {
        profiles: [
          {
            ...substitute,
            providerConfigs: [
              substitute.providerConfigs[0],
              { name: 'Other', providerName: 'codex' },
            ],
          },
        ],
        agents: [{ name: 'Worker', profileId: substitute.id, providerConfigName: 'Standard' }],
      };
      const created = await createFileProject(unique);
      expect(created.statusCode).toBe(201);
      const { project } = created.json<Pick<CreateFromRegistryResult, 'project'>>();
      const assertBinding = async () => {
        const {
          items: [agent],
        } = await api.storage.listAgents(project.id, 'main');
        const config = await api.storage.getProfileProviderConfig(agent.providerConfigId);
        expect(config).toMatchObject({ name: 'Standard', profileId: agent.profileId });
        expect(await api.storage.getProvider(config.providerId)).toMatchObject({ name: 'copilot' });
      };
      await assertBinding();
      expect((await importTemplate(project.id, unique)).json()).toMatchObject({ success: true });
      await assertBinding();
    });
  });

  it('reports the shipped teams-dev ready to import with only Claude', async () => {
    await api.storage.createProvider({ name: 'claude' });
    const { content } = api.app.get(UnifiedTemplateService).getBundledTemplate('teams-dev');
    const existing = await createImportTarget();

    const dryRun = await api.app.inject({
      method: 'POST',
      url: `/api/projects/${existing.id}/import?dryRun=true`,
      payload: content,
    });

    expect(dryRun.statusCode).toBe(201);
    expect(dryRun.json()).toMatchObject({ readiness: { ready: true } });
  });

  it('refuses duplicate agent names before creating a project', async () => {
    await cached({ agents: [{ name: 'Coder' }, { name: 'coder' }] });

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json().message).toBe('Template has duplicate agent names');
    expect(projects()).toEqual([]);
  });

  it('applies the other sections when a team references a missing agent', async () => {
    const preset = { name: 'Default preset', agentConfigs: [] };
    await cached({
      ...template,
      teams: [{ name: 'Broken team', memberAgentNames: ['Missing agent'] }],
      watchers: [
        {
          name: 'Build watcher',
          enabled: false,
          scope: 'all',
          pollIntervalMs: 5000,
          viewportLines: 100,
          condition: { type: 'contains', pattern: 'build failed' },
          cooldownMs: 10000,
          cooldownMode: 'time',
          eventName: 'build-failed',
        },
      ],
      presets: [preset],
    });

    const created = await createProject();

    expect(created.statusCode).toBe(201);
    const { project, imported, promptTransfer } = created.json<CreateFromRegistryResult>();
    expect(imported).toEqual({ statuses: 1, prompts: 1, profiles: 0, agents: 0 });
    expect(promptTransfer).toEqual({ imported: 1, deleted: 0, preserved: 0, skipped: 0 });
    const { items: teams } = await api.app.get(TeamsService).listTeams(project.id, 'main');
    expect(teams).toEqual([]);
    expect(await api.storage.listWatchers(project.id)).toEqual([
      expect.objectContaining({ name: 'Build watcher' }),
    ]);
    const settings = api.app.get(SettingsService);
    expect(await api.storage.getInitialSessionPrompt(project.id)).toMatchObject({
      title: 'Start here',
    });
    expect(settings.getProjectPresets(project.id)).toEqual([preset]);
    expect(settings.getProjectTemplateMetadata(project.id)).toMatchObject({ templateSlug: slug });
  });

  it.each([
    ['initialSessionPromptIds', 'SETTINGS_UNREADABLE'],
    ['registryTemplates', 'SETTINGS_UNREADABLE'],
    ['autoClean.statusIds', 'SETTINGS_UNREADABLE'],
    ['projectPresets', 'PRESETS_UNREADABLE'],
  ])(
    'refuses an unreadable %s map before creating a project and succeeds after repair',
    async (key, code) => {
      await cached(template);
      writeRawSettingValue(api.sqlite, key, '[]');

      const refusal = await createProject();

      expect(refusal.statusCode).toBe(400);
      expect(refusal.json()).toMatchObject({ code, details: { key } });
      expect(projects()).toEqual([]);
      expect(api.sqlite.prepare('SELECT value FROM settings WHERE key = ?').get(key)).toEqual({
        value: '[]',
      });

      writeRawSettingValue(api.sqlite, key, '{}');
      const created = await createProject();

      expect(created.statusCode).toBe(201);
      const { project, imported } = created.json<CreateFromRegistryResult>();
      expect(projects()).toEqual([{ id: project.id }]);
      expect(imported.statuses).toBe(1);
      const { items } = await api.storage.listStatuses(project.id);
      expect(items).toEqual([expect.objectContaining(importedStatus)]);
      expect(api.app.get(SettingsService).getAutoCleanStatusIds(project.id)).toEqual([items[0].id]);
    },
  );

  it('refuses an invalid cached template before creating a project', async () => {
    await cached({ statuses: [{ label: 'Missing position', color: '#33aaff' }] });

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json()).toMatchObject({ message: 'Invalid template format' });
    expect(projects()).toEqual([]);
  });

  it.each([
    {
      event: 'INSERT ON projects',
      key: 'initialSessionPromptIds',
      stage: 'after the project insert',
    },
    { event: 'INSERT ON statuses', key: 'autoClean.statusIds', stage: 'during status creation' },
  ])('propagates an unreadable-map refusal $stage', async ({ event, key }) => {
    await cached(template);
    api.sqlite.exec(`
      CREATE TRIGGER corrupt_setting_after_precheck AFTER ${event}
      BEGIN
        INSERT INTO settings (id, key, value, created_at, updated_at)
        VALUES ('race-map', '${key}', '[]', 'T', 'T')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      END;
    `);

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(400);
    expect(refusal.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE', details: { key } });
    expect(projects()).toHaveLength(1);
  });

  it('rolls back the project if a core status write fails', async () => {
    await cached(template);
    api.sqlite.exec(`
      CREATE TRIGGER reject_template_status BEFORE INSERT ON statuses
      WHEN NEW.label = 'Template Ready'
      BEGIN
        SELECT RAISE(ABORT, 'template status rejected');
      END;
    `);

    const refusal = await createProject();

    expect(refusal.statusCode).toBe(500);
    expect(projects()).toEqual([]);
  });

  it('leaves a stored legacy idle watcher unchanged on export and on an import preview', async () => {
    const project = await createImportTarget();
    const watcher = await api.storage.createWatcher({
      projectId: project.id,
      name: 'Legacy idle',
      description: null,
      enabled: false,
      scope: 'all',
      scopeFilterId: null,
      pollIntervalMs: 5000,
      viewportLines: 50,
      idleAfterSeconds: 0,
      condition: { type: 'contains', pattern: 'placeholder' },
      cooldownMs: 60000,
      cooldownMode: 'time',
      eventName: 'watcher.conversation.compact_request',
    });
    const legacyCondition = JSON.stringify({ type: 'idle', pattern: '30' });
    const readCondition = () =>
      (
        api.sqlite
          .prepare('SELECT condition FROM terminal_watchers WHERE id = ?')
          .get(watcher.id) as {
          condition: string;
        }
      ).condition;
    api.sqlite
      .prepare('UPDATE terminal_watchers SET condition = ? WHERE id = ?')
      .run(legacyCondition, watcher.id);

    const exported = await exportProject(project.id);
    expect(exported.watchers).toEqual([
      expect.objectContaining({ name: 'Legacy idle', idleAfterSeconds: 30 }),
    ]);
    expect(readCondition()).toBe(legacyCondition);
    const preview = await importTemplate(project.id, template, true);

    expect(preview.statusCode).toBe(201);
    expect(readCondition()).toBe(legacyCondition);
  });
});
