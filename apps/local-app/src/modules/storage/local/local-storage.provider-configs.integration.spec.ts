import { createTestDatabase } from '../../../common/test/test-database.helper';
import { LocalStorageService } from './local-storage.service';
import { ConflictError, NotFoundError, ValidationError } from '../../../common/errors/error-types';
import type { CreateAgent, CreateProfileProviderConfig } from '../models/domain.models';
import { createTrackInput } from '../../../../test/factories/track';

// SQLite exercises position allocation, JSON round trips and query filters together.
describe('LocalStorageService - ProfileProviderConfigs', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let service: LocalStorageService;
  let input: CreateProfileProviderConfig;

  beforeEach(async () => {
    database = createTestDatabase();
    service = new LocalStorageService(database.db);
    const provider = await service.createProvider({ name: 'Provider One' });
    const profile = await service.createAgentProfile({ name: 'Profile One' });
    input = {
      profileId: profile.id,
      providerId: provider.id,
      name: 'claude-config',
      options: '{"model": "claude-3"}',
      env: { API_KEY: 'test-key', DEBUG: 'true' },
    };
  });

  afterEach(() => database.sqlite.close());

  function writeRawEnv(id: string, env: string): void {
    database.sqlite
      .prepare('UPDATE profile_provider_configs SET env = ? WHERE id = ?')
      .run(env, id);
  }

  describe('createProfileProviderConfig', () => {
    it('creates a provider config with its returned values persisted', async () => {
      const result = await service.createProfileProviderConfig(input);

      expect(result).toMatchObject(input);
      expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.createdAt).toEqual(result.updatedAt);
      await expect(service.getProfileProviderConfig(result.id)).resolves.toEqual(result);
    });

    it('auto-assigns position as max+1 when not provided', async () => {
      await service.createProfileProviderConfig({ ...input, position: 2 });
      const result = await service.createProfileProviderConfig({ ...input, name: 'auto-position' });

      expect(result.position).toBe(3);
    });

    it('uses the provided position when given', async () => {
      const result = await service.createProfileProviderConfig({ ...input, position: 5 });

      await expect(service.getProfileProviderConfig(result.id)).resolves.toMatchObject({
        position: 5,
      });
    });

    it('creates a provider config with null env and options', async () => {
      const result = await service.createProfileProviderConfig({
        ...input,
        env: null,
        options: null,
      });

      expect(result).toMatchObject({ name: input.name, options: null, env: null });
      await expect(service.getProfileProviderConfig(result.id)).resolves.toEqual(result);
    });
  });

  describe('getProfileProviderConfig', () => {
    it('throws NotFoundError when the provider config does not exist', async () => {
      await expect(service.getProfileProviderConfig('nonexistent-id')).rejects.toThrow(
        NotFoundError,
      );
    });

    it.each([
      ['invalid JSON', '{invalid json', /Invalid JSON in provider config env field/],
      ['not object', '"just a string"', /env must be an object/],
      ['non-string value', '{"KEY": 123}', /env\["KEY"\] must be a string/],
    ])('rejects env containing %s', async (_label, env, message) => {
      const config = await service.createProfileProviderConfig(input);
      writeRawEnv(config.id, env);

      const read = service.getProfileProviderConfig(config.id);
      await expect(read).rejects.toThrow(ValidationError);
      await expect(read).rejects.toThrow(message);
    });
  });

  describe('listProfileProviderConfigsByProfile', () => {
    it('returns configs for a profile ordered by position with provider names', async () => {
      const otherProvider = await service.createProvider({ name: 'Provider Two' });
      const otherProfile = await service.createAgentProfile({ name: 'Excluded profile' });
      const first = await service.createProfileProviderConfig({
        ...input,
        providerId: otherProvider.id,
        position: 0,
        env: { KEY: 'first' },
      });
      const second = await service.createProfileProviderConfig({
        ...input,
        name: 'second',
        position: 1,
        env: { KEY: 'second' },
      });
      await service.createProfileProviderConfig({ ...input, profileId: otherProfile.id });

      await expect(service.listProfileProviderConfigsByProfile(input.profileId)).resolves.toEqual([
        { ...first, providerName: 'Provider Two' },
        { ...second, providerName: 'Provider One' },
      ]);
    });

    it('returns an empty array when the profile has no configs', async () => {
      await expect(service.listProfileProviderConfigsByProfile(input.profileId)).resolves.toEqual(
        [],
      );
    });

    it('throws ValidationError when a config has corrupt env JSON', async () => {
      await service.createProfileProviderConfig(input);
      const corrupt = await service.createProfileProviderConfig({ ...input, name: 'Corrupt' });
      writeRawEnv(corrupt.id, '{corrupt json');

      const read = service.listProfileProviderConfigsByProfile(input.profileId);
      await expect(read).rejects.toThrow(ValidationError);
      await expect(read).rejects.toThrow(/Invalid JSON in provider config env field/);
    });
  });

  describe('listProfileProviderConfigsByIds', () => {
    it('returns an empty array when no ids are provided', async () => {
      await expect(service.listProfileProviderConfigsByIds([])).resolves.toEqual([]);
    });

    it('returns only the configs for the specified ids', async () => {
      const first = await service.createProfileProviderConfig({
        ...input,
        env: { KEY1: 'value1' },
      });
      const second = await service.createProfileProviderConfig({
        ...input,
        name: 'second',
        env: { KEY2: 'value2' },
      });
      await service.createProfileProviderConfig({ ...input, name: 'exclude' });

      const configs = await service.listProfileProviderConfigsByIds([first.id, second.id]);

      expect(configs).toHaveLength(2);
      expect(configs).toEqual(expect.arrayContaining([first, second]));
    });
  });

  it('refuses to delete a config referenced by an agent', async () => {
    const project = await service.createProject({
      name: 'Project',
      rootPath: '/tmp/config-reference',
      description: null,
      isTemplate: false,
    });
    const profile = await service.createAgentProfile({ projectId: project.id, name: 'Profile' });
    const config = await service.createProfileProviderConfig({ ...input, profileId: profile.id });
    await service.createAgent({
      name: 'Agent',
      projectId: project.id,
      profileId: profile.id,
      providerConfigId: config.id,
    });

    await expect(service.deleteProfileProviderConfig(config.id)).rejects.toThrow(ValidationError);
    await expect(service.getProfileProviderConfig(config.id)).resolves.toEqual(config);
  });

  it('serializes and deserializes env values with embedded quotes', async () => {
    const env = { API_KEY: 'test-key', DEBUG: 'true', COMPLEX_VALUE: 'value with "quotes"' };
    const config = await service.createProfileProviderConfig({ ...input, env });

    const stored = database.sqlite
      .prepare('SELECT env FROM profile_provider_configs WHERE id = ?')
      .pluck()
      .get(config.id);
    expect(stored).toBe(JSON.stringify(env));
    await expect(service.getProfileProviderConfig(config.id)).resolves.toMatchObject({ env });
  });
});

// The writer's RETURNING row and JSON storage require real SQL.
describe('LocalStorageService - provider config updates', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let configId: string;

  beforeEach(async () => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    const provider = await storage.createProvider({ name: 'test-provider' });
    const profile = await storage.createAgentProfile({ name: 'Profile' });
    const config = await storage.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: 'Default',
      options: '{"model":"old"}',
      env: { OLD_KEY: 'old-value' },
    });
    configId = config.id;
  });

  afterEach(() => database.sqlite.close());

  it.each([{ NEW_KEY: 'new-value' }, null])('persists an env update to %j', async (env) => {
    const options = '{"model":"updated"}';
    const updated = await storage.updateProfileProviderConfig(configId, { options, env });

    expect(updated).toMatchObject({ id: configId, name: 'Default', options, env });
    await expect(storage.getProfileProviderConfig(configId)).resolves.toEqual(updated);
  });

  it('throws when updating a missing config', async () => {
    await expect(
      storage.updateProfileProviderConfig('missing', { options: 'changed' }),
    ).rejects.toThrow(NotFoundError);
  });
});

// The refusal reads the config, its agents and their tracks in the transaction of the write.
describe('LocalStorageService - provider change of a config', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let storage: LocalStorageService;
  let projectId: string;
  let codexId: string;
  let config: CreateProfileProviderConfig;

  beforeEach(async () => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    const project = await storage.createProject({
      name: 'Project',
      rootPath: '/tmp/provider-change',
      description: null,
      isTemplate: false,
    });
    projectId = project.id;
    const claude = await storage.createProvider({ name: 'claude' });
    codexId = (await storage.createProvider({ name: 'codex' })).id;
    const profile = await storage.createAgentProfile({ projectId, name: 'Coder' });
    config = {
      profileId: profile.id,
      providerId: claude.id,
      name: 'Default',
      options: '--secret-option',
      env: { API_KEY: 'secret-value' },
    };
  });

  afterEach(() => database.sqlite.close());

  const createAgent = (configId: string, agent: Partial<CreateAgent> = {}) =>
    storage.createAgent({
      name: 'Agent',
      projectId,
      profileId: config.profileId,
      providerConfigId: configId,
      ...agent,
    });
  const rows = () => ({
    configs: database.sqlite.prepare('SELECT * FROM profile_provider_configs ORDER BY id').all(),
    agents: database.sqlite.prepare('SELECT * FROM agents ORDER BY id').all(),
  });

  async function expectRefused(change: Promise<unknown>, before: unknown) {
    const error = await change.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ConflictError);
    expect(rows()).toEqual(before);
    const { message, details } = error as ConflictError;
    expect(JSON.stringify([message, details])).not.toMatch(/secret/);
    return { message, details };
  }

  it.each([
    { stored: { model: 'claude-opus' }, request: {}, fields: ['model'] },
    { stored: { effort: 'high' }, request: {}, fields: ['effort'] },
    { stored: { model: 'claude-opus', effort: 'high' }, request: {}, fields: ['model', 'effort'] },
    {
      stored: { model: 'claude-opus', effort: 'high' },
      request: { model: 'gpt-5', name: 'Renamed' },
      fields: ['effort'],
    },
  ])('refuses $request while the config keeps $stored', async ({ stored, request, fields }) => {
    const { id } = await storage.createProfileProviderConfig({ ...config, ...stored });

    const { message, details } = await expectRefused(
      storage.updateProfileProviderConfig(id, { providerId: codexId, ...request }),
      rows(),
    );
    expect(message).toContain(`Set ${fields.join(' and ')} in this request`);
    expect(details).toEqual({
      code: 'PROVIDER_CHANGE_KEEPS_MODEL',
      configId: id,
      fields,
      agents: [],
    });
  });

  it('refuses while an agent of any track has an override, also a disabled one', async () => {
    const { id } = await storage.createProfileProviderConfig(config);
    const other = await storage.createProfileProviderConfig({ ...config, name: 'Other' });
    const track = await storage.createTrack(
      createTrackInput(projectId, 'feature', { name: 'Feature' }),
    );
    const main = await createAgent(id, { modelOverride: 'claude-opus' });
    const copy = await createAgent(id, { trackId: track.id, effortOverride: 'high' });
    const disabled = await createAgent(id, { name: 'Off', modelOverride: 'claude-haiku' });
    database.sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(disabled.id);
    await createAgent(id, { name: 'Clean' });
    await createAgent(other.id, { name: 'Elsewhere', modelOverride: 'claude-opus' });

    const { message, details } = await expectRefused(
      storage.updateProfileProviderConfig(id, { providerId: codexId, model: null, effort: null }),
      rows(),
    );
    expect(message).toContain('Agent, Agent (track Feature), Off.');
    expect(message).not.toMatch(/Clean|Elsewhere|Set model/);
    expect(details).toMatchObject({
      fields: [],
      agents: [
        { id: main.id, name: 'Agent', trackId: null },
        { id: copy.id, name: 'Agent', trackId: track.id },
        { id: disabled.id, name: 'Off', trackId: null },
      ],
    });
  });

  it.each([
    { stored: {}, request: {} },
    {
      stored: { model: 'claude-opus', effort: 'high' },
      request: { model: 'gpt-5', effort: null },
    },
  ])('moves a config with $stored for the request $request', async ({ stored, request }) => {
    const { id } = await storage.createProfileProviderConfig({ ...config, ...stored });
    await createAgent(id);

    await expect(
      storage.updateProfileProviderConfig(id, { providerId: codexId, ...request }),
    ).resolves.toMatchObject({ providerId: codexId, model: null, effort: null, ...request });
  });

  it('keeps an omitted model and the overrides when the provider does not change', async () => {
    const { id } = await storage.createProfileProviderConfig({ ...config, model: 'claude-opus' });
    const agent = await createAgent(id, { modelOverride: 'claude-haiku' });

    await storage.updateProfileProviderConfig(id, { name: 'Renamed' });
    await expect(
      storage.updateProfileProviderConfig(id, { providerId: config.providerId, effort: 'high' }),
    ).resolves.toMatchObject({ name: 'Renamed', model: 'claude-opus', effort: 'high' });
    await expect(storage.getAgent(agent.id)).resolves.toEqual(agent);
  });

  it('sees an override that was queued before the provider change', async () => {
    const { id } = await storage.createProfileProviderConfig(config);
    const agent = await createAgent(id);

    const [override, change] = await Promise.allSettled([
      storage.updateAgent(agent.id, { modelOverride: 'claude-opus' }),
      storage.updateProfileProviderConfig(id, { providerId: codexId }),
    ]);
    expect(override.status).toBe('fulfilled');
    expect(change).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
    await expect(storage.getProfileProviderConfig(id)).resolves.toMatchObject({
      providerId: config.providerId,
    });
  });
});
