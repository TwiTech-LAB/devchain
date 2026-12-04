import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { PROJECT_REPLICA_SETTING_KEYS, type ProjectReplicaSettingKey } from '@devchain/shared';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { createTestDatabase } from '../../../common/test/test-database.helper';
import type { ProjectSettingsTemplateInput } from '../../projects/helpers/profile-mapping.helpers';
import { applyProjectSettingsWithHelper } from '../../projects/helpers/project-runtime.helpers';
import type { RegistryClientService } from '../../registry/services/registry-client.service';
import { RegistryOrchestrationService } from '../../registry/services/registry-orchestration.service';
import type { TemplateCacheService } from '../../registry/services/template-cache.service';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { LocalStorageService } from '../../storage/local/local-storage.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { SettingsController } from '../controllers/settings.controller';
import { SettingsService } from '../services/settings.service';
import { assertProjectMapsReadable, removeProjectSlices } from './project-settings-slices';

const stamp = '2025-01-01T00:00:00.000Z';
const metadata = {
  templateSlug: 'tracked',
  installedVersion: '1.0.0',
  installedAt: stamp,
  registryUrl: 'https://registry.example.test',
};
const preset = { name: 'Base', agentConfigs: [] };
const corruptValues = ['{broken', '[]'];

// Real SQLite and the write queue expose lost updates and rollbacks across requests.
describe('Project settings slices', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let settings: SettingsService;
  let storage: LocalStorageService;
  let gate: ProjectWriteGate;
  const first = randomUUID();
  const second = randomUUID();
  const statusIds = [randomUUID(), randomUUID()];

  beforeEach(() => {
    database = createTestDatabase();
    storage = new LocalStorageService(database.db);
    gate = new ProjectWriteGate();
    gate.bindStorage(storage);
    settings = new SettingsService(database.db, new EventEmitter2(), gate);
  });

  afterEach(() => database.sqlite.close());

  function seedRaw(key: string, value: string): void {
    database.sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(randomUUID(), key, value, stamp, stamp);
  }

  function storedRows(): unknown[] {
    return database.sqlite.prepare('SELECT * FROM settings ORDER BY key').all();
  }

  const writers: Array<[ProjectReplicaSettingKey, string, () => Promise<unknown>]> = [
    [
      'autoClean.statusIds',
      'set auto-clean statuses',
      () => settings.setAutoCleanStatusIds(first, statusIds),
    ],
    [
      'messagePool.projects',
      'set message pooling',
      () => settings.setProjectPoolSettings(first, { enabled: true }),
    ],
    [
      'messagePool.projects',
      'clear message pooling',
      () => settings.setProjectPoolSettings(first, null),
    ],
    [
      'registryTemplates',
      'set registry metadata',
      () => settings.setProjectTemplateMetadata(first, metadata),
    ],
    [
      'registryTemplates',
      'clear registry metadata',
      () => settings.clearProjectTemplateMetadata(first),
    ],
    [
      'registryTemplates',
      'record a registry update check',
      () => settings.updateLastUpdateCheck(first),
    ],
    [
      'initialSessionPromptIds',
      'set the project prompt',
      () => settings.updateSettings({ projectId: first, initialSessionPromptId: null }),
    ],
    ['projectPresets', 'replace presets', () => settings.setProjectPresets(first, [])],
    [
      'projectPresets',
      'merge template presets',
      () => settings.mergeProjectTemplatePresets(first, [preset], []),
    ],
    ['projectPresets', 'clear presets', () => settings.clearProjectPresets(first)],
    ['projectPresets', 'create a preset', () => settings.createProjectPreset(first, preset)],
    [
      'projectPresets',
      'update a preset',
      () => settings.updateProjectPreset(first, 'Base', { description: 'edited' }),
    ],
    ['projectPresets', 'delete a preset', () => settings.deleteProjectPreset(first, 'Base')],
    [
      'projectActivePresets',
      'set the active preset',
      () => settings.setProjectActivePreset(first, 'Base'),
    ],
    [
      'projectActivePresets',
      'clear the active preset',
      () => settings.setProjectActivePreset(first, null),
    ],
    [
      'projectActivePresets',
      'rename the active preset',
      () => settings.updateProjectPreset(first, 'Base', { name: 'Renamed' }),
    ],
    [
      'projectActivePresets',
      'delete the active preset',
      () => settings.deleteProjectPreset(first, 'Base'),
    ],
  ];

  describe.each(corruptValues)('unreadable map %j', (raw) => {
    it.each(writers)('refuses %s when asked to %s', async (key, _name, write) => {
      await settings.setProjectPresets(first, [preset]);
      await settings.setProjectActivePreset(first, preset.name);
      seedRaw(key, raw);
      const before = storedRows();

      await expect(write()).rejects.toMatchObject({
        statusCode: 400,
        code: key === 'projectPresets' ? 'PRESETS_UNREADABLE' : 'SETTINGS_UNREADABLE',
        details: { key },
      });
      expect(storedRows()).toEqual(before);
    });

    it('skips unreadable maps in settings, preset, prompt, auto-clean and message pool reads', async () => {
      for (const key of PROJECT_REPLICA_SETTING_KEYS) seedRaw(key, raw);
      const before = storedRows();

      const all = settings.getSettings();
      expect(all.initialSessionPromptIds).toBeUndefined();
      expect(all.autoClean?.statusIds).toBeUndefined();
      expect(all.messagePool?.projects).toBeUndefined();
      expect(all.registryTemplates).toBeUndefined();
      expect(all.projectPresets).toBeUndefined();
      expect(all.projectActivePresets).toBeUndefined();
      expect(settings.getAutoCleanStatusIds(first)).toEqual([]);
      expect(settings.getProjectPresets(first)).toEqual([]);
      expect(settings.getProjectActivePreset(first)).toBeNull();
      expect(settings.getMessagePoolConfigForProject(first)).toEqual(
        settings.getMessagePoolConfig(),
      );
      await expect(storage.getInitialSessionPrompt(first)).resolves.toBeNull();
      expect(storedRows()).toEqual(before);
    });

    it('rolls back the composite save when a later settings map is unreadable', async () => {
      seedRaw('messagePool.projects', raw);
      const before = storedRows();

      await expect(
        settings.setProjectSettings(first, {
          initialSessionPromptId: randomUUID(),
          autoCleanStatusIds: statusIds,
          messagePoolSettings: { enabled: false },
          epicAssignedTemplate: 'Template',
        }),
      ).rejects.toMatchObject({ statusCode: 400, details: { key: 'messagePool.projects' } });
      expect(storedRows()).toEqual(before);
    });
  });

  it.each([
    ['an object', { [statusIds[0]]: true }],
    ['a string that contains a status id', `cleared in ${statusIds[0]}`],
    ['a list with values that are not ids', [statusIds[0], 7, null]],
  ])('reads only status ids from an auto-clean entry that is %s', (_label, entry) => {
    seedRaw('autoClean.statusIds', JSON.stringify({ [first]: entry }));
    const before = storedRows();

    const ids = settings.getAutoCleanStatusIds(first);

    expect(ids).toEqual(Array.isArray(entry) ? [statusIds[0]] : []);
    expect(ids.includes(statusIds[1])).toBe(false);
    expect(storedRows()).toEqual(before);
  });

  it('edits a preset without reading an unreadable active preset map when its name is unchanged', async () => {
    await settings.setProjectPresets(first, [preset]);
    seedRaw('projectActivePresets', '[]');

    await settings.updateProjectPreset(first, preset.name, { description: 'Edited' });

    expect(settings.getProjectPresets(first)).toEqual([{ ...preset, description: 'Edited' }]);
    expect(settings.getSetting('projectActivePresets')).toBe('[]');
  });

  it('rolls back project slices when the composite save cannot write its global template', async () => {
    const before = storedRows();
    database.sqlite.exec(`
      CREATE TRIGGER refuse_template BEFORE INSERT ON settings
      WHEN NEW.key = 'events.epicAssigned.template'
      BEGIN SELECT RAISE(ABORT, 'template write refused'); END;
    `);

    await expect(
      settings.setProjectSettings(first, {
        initialSessionPromptId: randomUUID(),
        autoCleanStatusIds: statusIds,
        messagePoolSettings: { enabled: false },
        epicAssignedTemplate: 'Template',
      }),
    ).rejects.toThrow('template write refused');
    expect(storedRows()).toEqual(before);
  });

  it('preserves concurrent per-project message pool saves and clears', async () => {
    await Promise.all([
      settings.setProjectPoolSettings(first, { delayMs: 7000 }),
      settings.setProjectPoolSettings(second, { enabled: false }),
    ]);
    expect(settings.getSettings().messagePool?.projects).toEqual({
      [first]: { delayMs: 7000 },
      [second]: { enabled: false },
    });

    await Promise.all([
      settings.setProjectPoolSettings(first, { delayMs: 8000 }),
      settings.setProjectPoolSettings(second, null),
    ]);
    expect(settings.getSettings().messagePool?.projects).toEqual({ [first]: { delayMs: 8000 } });
  });

  it('preserves concurrent registry metadata saves and clears', async () => {
    await Promise.all([
      settings.setProjectTemplateMetadata(first, metadata),
      settings.setProjectTemplateMetadata(second, metadata),
    ]);
    expect(settings.getAllProjectTemplateMetadataMap()).toEqual(
      new Map([
        [first, metadata],
        [second, metadata],
      ]),
    );

    const changed = { ...metadata, installedVersion: '2.0.0' };
    await Promise.all([
      settings.setProjectTemplateMetadata(first, changed),
      settings.clearProjectTemplateMetadata(second),
    ]);
    expect(settings.getAllProjectTemplateMetadataMap()).toEqual(new Map([[first, changed]]));
  });

  it('records startup update check times for both tracked projects', async () => {
    await settings.updateSettings({ registryTemplates: { [first]: metadata, [second]: metadata } });
    const registry = {
      isAvailable: jest.fn().mockResolvedValue(true),
      checkForUpdates: jest.fn().mockResolvedValue([]),
    } as unknown as RegistryClientService;
    const orchestration = new RegistryOrchestrationService(
      registry,
      {} as TemplateCacheService,
      settings,
    );

    orchestration.onApplicationBootstrap();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(orchestration.getUpdateStatus().state).toBe('complete');
    for (const id of [first, second]) {
      const checkedAt = settings.getProjectTemplateMetadata(id)?.lastUpdateCheckAt;
      expect(checkedAt).toEqual(expect.any(String));
      expect(Number.isFinite(Date.parse(checkedAt ?? ''))).toBe(true);
    }
  });

  const templateVariants: Array<[string, ProjectSettingsTemplateInput | undefined]> = [
    [
      'explicit auto-clean labels',
      { autoCleanStatusLabels: ['Done'], messagePoolSettings: { enabled: false } },
    ],
    ['archive fallback with settings', { messagePoolSettings: { enabled: false } }],
    ['archive fallback without settings', undefined],
  ];
  it.each(templateVariants)(
    'preserves concurrent template settings with %s',
    async (_name, config) => {
      await Promise.all(
        [first, second].map((id, index) =>
          applyProjectSettingsWithHelper(
            id,
            config,
            {
              promptTitleToId: new Map(),
              resolveStatusId: () => statusIds[index],
            },
            settings,
          ),
        ),
      );
      expect(settings.getSettings().autoClean?.statusIds).toEqual({
        [first]: [statusIds[0]],
        [second]: [statusIds[1]],
      });
      if (config?.messagePoolSettings) {
        expect(settings.getSettings().messagePool?.projects).toEqual({
          [first]: config.messagePoolSettings,
          [second]: config.messagePoolSettings,
        });
      }
    },
  );

  it('skips SQL writes for unchanged entries and absent removals', async () => {
    await settings.setProjectPoolSettings(first, { enabled: true, maxMessages: 10 });
    const before = storedRows();
    database.sqlite.exec(`
      CREATE TRIGGER refuse_settings_insert BEFORE INSERT ON settings
      BEGIN SELECT RAISE(ABORT, 'unexpected write'); END;
    `);

    await settings.setProjectPoolSettings(first, { maxMessages: 10, enabled: true });
    await settings.setProjectPoolSettings(second, null);
    await settings.updateLastUpdateCheck(second);
    expect(storedRows()).toEqual(before);
  });

  it('skips corrupt rows during teardown and propagates SQL errors for rollback', async () => {
    await settings.updateSettings({
      initialSessionPromptIds: { [first]: null, [second]: null },
      autoClean: { statusIds: { [first]: [], [second]: [] } },
    });
    seedRaw('projectPresets', '[]');
    const before = storedRows();
    const runner = new TransactionRunner(database.sqlite);
    database.sqlite.exec(`
      CREATE TRIGGER refuse_auto_clean BEFORE UPDATE ON settings
      WHEN NEW.key = 'autoClean.statusIds'
      BEGIN SELECT RAISE(ABORT, 'auto-clean write refused'); END;
    `);

    await expect(
      runner.runImmediateQueuedOrJoin(() => removeProjectSlices(database.sqlite, first)),
    ).rejects.toThrow('auto-clean write refused');
    expect(storedRows()).toEqual(before);

    database.sqlite.exec('DROP TRIGGER refuse_auto_clean');
    await runner.runImmediateQueuedOrJoin(() => removeProjectSlices(database.sqlite, first));
    expect(settings.getSettings().initialSessionPromptIds).toEqual({ [second]: null });
    expect(settings.getSettings().autoClean?.statusIds).toEqual({ [second]: [] });
    expect(settings.getSetting('projectPresets')).toBe('[]');
    expect(() => assertProjectMapsReadable(database.sqlite, ['projectPresets'])).toThrow(
      expect.objectContaining({ code: 'PRESETS_UNREADABLE' }),
    );
  });

  // Fastify injection also exercises the request parser and actual error response.
  describe('settings API', () => {
    let app: NestFastifyApplication;

    beforeEach(async () => {
      const module = await Test.createTestingModule({
        controllers: [SettingsController],
        providers: [
          { provide: ProjectWriteGate, useValue: gate },
          { provide: SettingsService, useValue: settings },
          { provide: STORAGE_SERVICE, useValue: storage },
        ],
      }).compile();
      app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      app.useGlobalFilters(new AllExceptionsFilter());
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
    });

    afterEach(async () => app.close());

    const saveAutoClean = (id: string, ids: string[]) =>
      app.inject({
        method: 'POST',
        url: `/api/settings/autoclean/${id}`,
        payload: { statusIds: ids },
      });
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings', payload });

    it('preserves two auto-clean requests that enter the queue before either writes', async () => {
      const controller = app.get(SettingsController);
      await Promise.all([
        controller.updateAutoCleanStatusIds(first, { statusIds: [statusIds[0]] }),
        controller.updateAutoCleanStatusIds(second, { statusIds: [statusIds[1]] }),
      ]);

      expect(settings.getAutoCleanStatusIds(first)).toEqual([statusIds[0]]);
      expect(settings.getAutoCleanStatusIds(second)).toEqual([statusIds[1]]);
    });

    it.each(corruptValues)(
      'returns 400 for a corrupt auto-clean row %j and preserves it',
      async (raw) => {
        seedRaw('autoClean.statusIds', raw);
        const before = storedRows();

        const response = await saveAutoClean(first, statusIds);

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          code: 'SETTINGS_UNREADABLE',
          details: { key: 'autoClean.statusIds' },
        });
        expect(storedRows()).toEqual(before);
      },
    );

    it.each(corruptValues)(
      'returns 400 for a project prompt update against a corrupt map %j',
      async (raw) => {
        seedRaw('initialSessionPromptIds', raw);
        const before = storedRows();

        const response = await put({ projectId: first, initialSessionPromptId: null });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          code: 'SETTINGS_UNREADABLE',
          details: { key: 'initialSessionPromptIds' },
        });
        expect(storedRows()).toEqual(before);
      },
    );

    it.each([
      ['messagePool.projects', { messagePool: { projects: {} } }],
      ['projectPresets', { projectPresets: {} }],
    ])(
      'checks only edited maps, and repairs %s when no project is blocked',
      async (key, update) => {
        seedRaw(key, '[]');
        gate.markFrozen(first, stamp);

        expect((await put({ terminal: { scrollbackLines: 5000 } })).statusCode).toBe(200);
        const before = storedRows();
        const response = await put(update);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE', details: { key } });
        expect(storedRows()).toEqual(before);

        gate.markThawed(first);
        expect((await put(update)).statusCode).toBe(200);
        expect(settings.getSetting(key)).toBe('{}');
      },
    );
  });
});
