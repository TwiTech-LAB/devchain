import { ClaudeAdapter, CodexAdapter, ProviderAdapterFactory } from '../../providers/adapters';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { PtyService } from '../../terminal/services/pty.service';
import { SessionRuntime } from '../../sessions/services/session-runtime/session-runtime.service';
// Two booted apps exercise the real operation ordering, replica rows, streaming parser and filesystem isolation.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { request as httpRequest } from 'node:http';
import {
  startTwoInstances,
  waitForValue,
  type TwoInstances,
  type TestInstance,
} from '../../../common/test/two-instance.fixture';
import {
  seedReplicaSource,
  replicaSeeder,
  ensureProvider,
  T,
} from '../replica/__fixtures__/replica-seed';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { TranscriptFilesService } from './transcript-files.service';
import { RemoteHostClient } from '../operations/remote-host.client';
import { managedWorktreePath } from '../../worktrees/worktree-path';
import { encodeClaudeProjectPath } from '../../session-reader/adapters/claude-session-reader.adapter';
import { createTrackInput } from '../../../../test/factories/track';
import { TranscriptHandoff } from '../operations/transcript-handoff';
import {
  TRANSCRIPT_LIST_REF_LIMIT,
  type TranscriptFile,
  type TranscriptRef,
} from './transcript-transfer.dto';

const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const claude: TranscriptFile = { provider: 'claude', path: `-tmp-A/${uuid}.jsonl` };
const codex: TranscriptFile = {
  provider: 'codex',
  path: '2026/09/26/rollout-2026-09-26T12-00-00-session.jsonl',
};
const sub: TranscriptFile = {
  provider: 'claude',
  path: `-tmp-A/${uuid}/subagents/agent-abc.jsonl`,
};
const tool: TranscriptFile = { provider: 'claude', path: `-tmp-A/${uuid}/tool-results/output.txt` };

jest.setTimeout(60_000);

describe('recorded transcript handoff', () => {
  let instances: TwoInstances;
  let remoteId: string;
  const files = (instance: TestInstance) => instance.app.get(TranscriptFilesService);
  const client = () => instances.home.app.get(RemoteHostClient);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 'x');

  async function put(
    instance: TestInstance,
    file: TranscriptFile,
    body: string | Buffer,
  ): Promise<void> {
    const path = files(instance).path(file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  function session(instance: TestInstance, id: string, file: TranscriptFile): void {
    // Both real machines use the same absolute HOME. Separate test roots represent the physical disks.
    replicaSeeder(instance.sqlite).insert('sessions', {
      id,
      agent_id: file.provider === 'codex' ? 'agent-2' : 'agent-1',
      status: 'stopped',
      started_at: T,
      ended_at: T,
      transcript_path: files(instances.home).path(file),
      provider_name_at_launch: file.provider,
      provider_session_id: id,
      created_at: T,
      updated_at: T,
    });
  }
  async function operation(kind: 'attach' | 'detach', extra: Record<string, unknown> = {}) {
    const response = await fetch(`${instances.home.url}/api/remotes/${remoteId}/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'A', ...extra }),
    });
    expect(response.status).toBe(202);
    const started = (await response.json()) as RemoteOperation;
    return waitForValue(async () => {
      const result = await fetch(`${instances.home.url}/api/remotes/operations/${started.id}`);
      const value = (await result.json()) as RemoteOperation;
      if (value.state === 'failed') throw new Error(JSON.stringify(value.steps));
      return value.state === 'done' ? value : null;
    }, 30_000);
  }

  beforeAll(async () => {
    // The restores use executable stand-ins and a mocked pane. Skip MCP preflight
    // so a transcript handoff can be tested independently of provider registration.
    process.env.SKIP_PREFLIGHT = '1';
    instances = await startTwoInstances({
      transcriptRoots: (_name, dir) => ({
        claude: [join(dir, 'claude')],
        codex: [join(dir, 'codex')],
        devin: [join(dir, 'devin')],
      }),
    });
    seedReplicaSource(instances.home.sqlite);
    ensureProvider(instances.host.sqlite, 'host-claude', 'claude', null);
    ensureProvider(instances.host.sqlite, 'host-codex', 'codex', null);
    remoteId = (await instances.registerRemote()).id;
    await waitForValue(async () => {
      const result = await fetch(`${instances.home.url}/api/remotes`);
      return (await result.json()).items[0]?.online;
    }, 10_000);
  });
  afterAll(async () => {
    await instances?.close();
    delete process.env.SKIP_PREFLIGHT;
  });

  it('copies Claude companions and a >1 MiB Codex file on Connect, and returns host-only files on Disconnect', async () => {
    const { home, host } = instances;
    for (const file of [claude, sub, tool]) await put(home, file, `contents:${file.path}`);
    await put(home, codex, bytes);
    session(home, 'claude-recorded', claude);
    home.sqlite
      .prepare(
        "UPDATE profile_provider_configs SET provider_id = (SELECT id FROM providers WHERE name = 'codex') WHERE id = 'profile-a-config'",
      )
      .run();
    session(home, 'codex-recorded', codex);
    session(home, 'codex-missing', { provider: 'codex', path: '2026/09/26/rollout-missing.jsonl' });
    // A transcript outside the provider root is skipped and counted; it must not block Connect.
    replicaSeeder(home.sqlite).insert('sessions', {
      id: 'codex-elsewhere',
      agent_id: 'agent-2',
      status: 'stopped',
      started_at: T,
      ended_at: T,
      transcript_path: '/elsewhere/rollout-2026-09-26T00-00-00-elsewhere.jsonl',
      provider_name_at_launch: 'codex',
      provider_session_id: 'codex-elsewhere',
      created_at: T,
      updated_at: T,
    });
    await put(
      home,
      { provider: 'codex', path: '2026/09/26/rollout-unrecorded.jsonl' },
      'never moves',
    );
    const attached = await operation('attach');
    expect(attached.details.transcripts).toMatchObject({
      filesDone: 4,
      filesTotal: 4,
      missing: 1,
      skipped: 1,
    });
    expect(await readFile(files(host).path(codex))).toEqual(bytes);
    for (const file of [claude, sub, tool])
      expect(await readFile(files(host).path(file), 'utf8')).toBe(`contents:${file.path}`);
    expect(
      host.sqlite
        .prepare('SELECT provider_session_id FROM sessions WHERE id = ?')
        .get('codex-recorded'),
    ).toEqual({ provider_session_id: 'codex-recorded' });
    expect(await readdir(dirname(files(host).path(codex)))).toEqual([codex.path.split('/').at(-1)]);

    host.sqlite.prepare("UPDATE providers SET bin_path = '/bin/sh' WHERE name = 'codex'").run();
    const upload = jest.spyOn(client(), 'uploadTranscript');
    const report = jest.fn().mockResolvedValue(undefined);
    await home.app
      .get(TranscriptHandoff)
      .copy({ operation: attached, details: {}, progress: report }, 'A', 'push');
    expect(upload).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({
      transcripts: {
        filesDone: 0,
        filesTotal: 0,
        bytesDone: 0,
        bytesTotal: 0,
        missing: 1,
        skipped: 1,
      },
    });
    upload.mockRestore();

    const adapters = host.app.get(ProviderAdapterFactory);
    const adapter = jest
      .spyOn(adapters, 'getAdapter')
      .mockImplementation((name) => host.app.get(name === 'claude' ? ClaudeAdapter : CodexAdapter));
    host.sqlite.prepare("UPDATE providers SET bin_path = '/bin/sh' WHERE name = 'claude'").run();
    host.sqlite
      .prepare(
        "UPDATE profile_provider_configs SET provider_id = (SELECT id FROM providers WHERE name = 'claude') WHERE id = 'profile-a-config'",
      )
      .run();
    const terminal = host.app.get(TerminalIOService);
    Object.assign(terminal, { startHealthCheck: jest.fn(), stopHealthCheck: jest.fn() });
    const streaming = jest.spyOn(host.app.get(PtyService), 'startStreaming').mockResolvedValue();
    try {
      for (const [sessionId, resumeFlag] of [
        ['codex-recorded', 'resume'],
        ['claude-recorded', '--resume'],
      ]) {
        const restored = await host.app.get(SessionRuntime).restore(sessionId, 'A');
        expect(restored.status).toBe('running');
        expect(terminal.typeCommand).toHaveBeenLastCalledWith(expect.anything(), [
          '/bin/sh',
          expect.any(String),
        ]);
        // The mocked pane never runs the launch script, so it still holds the command.
        const [, [, script]] = jest.mocked(terminal.typeCommand).mock.lastCall!;
        const command = await readFile(script, 'utf8');
        expect(command).toContain(` '${resumeFlag}' `);
        expect(command).toContain(` '${sessionId}'\n`);
        expect(
          host.sqlite
            .prepare('SELECT status, provider_session_id FROM sessions WHERE id = ?')
            .get(sessionId),
        ).toEqual({ status: 'running', provider_session_id: sessionId });
      }
    } finally {
      streaming.mockRestore();
      adapter.mockRestore();
      host.sqlite
        .prepare(
          "UPDATE sessions SET status = 'stopped', ended_at = ? WHERE id IN ('codex-recorded', 'claude-recorded')",
        )
        .run(T);
    }

    const remoteCodex: TranscriptFile = {
      provider: 'codex',
      path: '2026/09/26/rollout-host-only.jsonl',
    };
    const remoteSub: TranscriptFile = {
      provider: 'claude',
      path: `-tmp-A/${uuid}/subagents/agent-new.jsonl`,
    };
    const remoteTool: TranscriptFile = {
      provider: 'claude',
      path: `-tmp-A/${uuid}/tool-results/new.txt`,
    };
    session(host, 'codex-host-only', remoteCodex);
    for (const file of [remoteCodex, remoteSub, remoteTool])
      await put(host, file, 'host-only contents');
    await put(host, claude, 'changed on host');
    await expect(readFile(files(home).path(remoteSub))).rejects.toThrow();
    const detached = await operation('detach');
    // Missing counts the host side (the source); files just copied home are not missing.
    expect(detached.details.transcripts).toMatchObject({
      filesDone: 4,
      filesTotal: 4,
      missing: 1,
      skipped: 1,
    });
    for (const file of [remoteCodex, remoteSub, remoteTool]) {
      const opened = await files(home).read(file);
      let text = '';
      for await (const chunk of opened.stream) text += chunk.toString();
      expect(text).toBe('host-only contents');
    }
    expect(await readFile(files(home).path(claude), 'utf8')).toBe('changed on host');
  });

  it('carries a Devin export and store session files, and copies same-size Devin changes back', async () => {
    const { home, host } = instances;
    const sessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const store = 'stores/A/cli';
    const exported: TranscriptFile = { provider: 'devin', path: `${sessionId}.json` };
    const log: TranscriptFile = {
      provider: 'devin',
      path: `${store}/sessions/brave-otter/log.jsonl`,
    };
    const meta: TranscriptFile = {
      provider: 'devin',
      path: `${store}/sessions/brave-otter/meta.json`,
    };
    for (const file of [exported, log, meta]) await put(home, file, `home:${file.path}`);
    const devinRoot = (instance: TestInstance) => dirname(files(instance).path(exported));
    const storeOnly = [`${store}/session_locks/brave-otter.lock`, `${store}/prompt_history.jsonl`];
    for (const path of storeOnly) {
      await mkdir(dirname(join(devinRoot(home), path)), { recursive: true });
      await writeFile(join(devinRoot(home), path), 'stays home');
    }
    replicaSeeder(home.sqlite).insert('sessions', {
      id: sessionId,
      agent_id: 'agent-1',
      status: 'stopped',
      started_at: T,
      ended_at: T,
      transcript_path: files(home).path(exported),
      provider_name_at_launch: 'devin',
      provider_session_id: 'brave-otter',
      created_at: T,
      updated_at: T,
    });

    await operation('attach');
    for (const file of [exported, log, meta])
      expect(await readFile(files(host).path(file), 'utf8')).toBe(`home:${file.path}`);
    for (const path of storeOnly)
      await expect(readFile(join(devinRoot(host), path))).rejects.toThrow();

    // Same size as before: only the Devin hash can tell the change apart.
    const metaOnHost = `HOME:${meta.path}`;
    await put(host, meta, metaOnHost);
    await put(host, log, `home:${log.path}\nturn on host`);
    const claudeOnHost = (await readFile(files(host).path(claude), 'utf8')).toUpperCase();
    await put(host, claude, claudeOnHost);
    const claudeAtHome = await readFile(files(home).path(claude), 'utf8');
    expect(claudeOnHost).not.toBe(claudeAtHome);

    await operation('detach');
    expect(await readFile(files(home).path(meta), 'utf8')).toBe(metaOnHost);
    expect(await readFile(files(home).path(log), 'utf8')).toBe(`home:${log.path}\nturn on host`);
    expect(await readFile(files(home).path(claude), 'utf8')).toBe(claudeAtHome);
  });

  it('an interrupted HTTP upload retains its old destination and retry completes', async () => {
    const retryBytes = Buffer.alloc(128 * 1024, 'x');
    await put(instances.home, codex, retryBytes);
    await put(instances.host, codex, 'old');
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        `${instances.host.url}/api/host/transcripts?${new URLSearchParams(codex)}`,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': retryBytes.length,
          },
        },
      );
      req.on('error', () => resolve());
      req.write(retryBytes.subarray(0, 65536), () => {
        setTimeout(() => req.destroy(new Error('interrupted')), 50);
      });
      req.on('response', () => reject(new Error('upload unexpectedly completed')));
    });
    await waitForValue(
      async () =>
        !(await readdir(dirname(files(instances.host).path(codex)))).some((name) =>
          name.endsWith('.part'),
        ),
      10_000,
      20,
    );
    expect(await readFile(files(instances.host).path(codex), 'utf8')).toBe('old');
    await client().uploadTranscript(remoteId, codex, files(instances.home));
    expect(await readFile(files(instances.host).path(codex))).toEqual(retryBytes);
  });

  // The two-instance harness is the cheapest layer that exercises Fastify's JSON body limit,
  // the route's reference-count validation, and handoff progress on Connect and Disconnect.
  it.each([
    { limit: 'byte', fillerCount: 7_000, padding: 'x'.repeat(145) },
    { limit: 'count', fillerCount: TRANSCRIPT_LIST_REF_LIMIT - 1, padding: '' },
  ])(
    'keeps transcript lists within the $limit limit on Connect and Disconnect',
    async ({ limit, fillerCount, padding }) => {
      const { home, host } = instances;
      const projectId = `list-${limit}`;
      for (const instance of [home, host]) {
        replicaSeeder(instance.sqlite).seedProject(projectId);
        if (limit === 'count')
          await instance.storage.createTrack(createTrackInput(projectId, 'topic'));
      }
      const folder =
        limit === 'count'
          ? encodeClaudeProjectPath(managedWorktreePath(projectId, 'topic'))
          : `-tmp-${projectId}`;
      const first: TranscriptRef = { provider: 'claude', path: `${folder}/${uuid}` };
      const last: TranscriptRef = {
        provider: 'claude',
        path: `${folder}/bbbbbbbb-cccc-dddd-eeee-ffffffffffff`,
      };
      const shared: TranscriptFile = {
        provider: 'claude',
        path: `${folder}/cccccccc-dddd-eeee-ffff-aaaaaaaaaaaa/tool-results/shared.txt`,
      };
      const missing = { ...shared, path: shared.path.replace('shared.txt', 'missing.txt') };
      const onlyInLast = { ...shared, path: shared.path.replace('shared.txt', 'only-in-last.txt') };
      const refs: TranscriptRef[] = [
        first,
        ...Array.from({ length: fillerCount }, (_, i) => ({
          provider: 'codex' as const,
          path: `2099/01/01/rollout-${i}${padding}.jsonl`,
        })),
        last,
      ];
      const fullBytes = Buffer.byteLength(JSON.stringify({ refs, dependencyProjectId: projectId }));
      expect(refs.length > TRANSCRIPT_LIST_REF_LIMIT).toBe(limit === 'count');
      expect(fullBytes > 1024 ** 2).toBe(limit === 'byte');

      const firstFile: TranscriptFile = { ...first, path: `${first.path}.jsonl` };
      const lastFile: TranscriptFile = { ...last, path: `${last.path}.jsonl` };
      const writeSender = async (instance: TestInstance, marker: string) => {
        const toolResult = (file: TranscriptFile) =>
          JSON.stringify({
            type: 'user',
            toolUseResult: { persistedOutputPath: files(instance).path(file) },
            marker,
          });
        await put(instance, firstFile, `${toolResult(shared)}\n${toolResult(missing)}\n`);
        await put(
          instance,
          lastFile,
          `${toolResult(shared)}\n${toolResult(missing)}\n${toolResult(onlyInLast)}\n`,
        );
        await put(instance, shared, marker);
      };
      const recorded = jest.spyOn(files(home), 'recordedProjectRefs').mockReturnValue({
        refs,
        skipped: 1,
      });
      const calls = jest.spyOn(client(), 'listTranscripts');
      try {
        const handoff = home.app.get(TranscriptHandoff);
        for (const [direction, sender, receiver, marker] of [
          ['push', home, host, 'home'],
          ['pull', host, home, 'longer host output'],
        ] as const) {
          await writeSender(sender, marker);
          const baseline = await files(sender).list(refs, projectId);
          expect(baseline.files).toHaveLength(3);
          expect(baseline.skipped).toBe(2);
          const progress = jest.fn().mockResolvedValue(undefined);
          calls.mockClear();

          await handoff.copy(
            { operation: { id: projectId, remoteId } as RemoteOperation, details: {}, progress },
            projectId,
            direction,
          );

          const requests = calls.mock.calls.map(([, request]) => request);
          expect(requests.length).toBeGreaterThan(1);
          for (const request of requests) {
            expect(request.refs.length).toBeLessThanOrEqual(TRANSCRIPT_LIST_REF_LIMIT);
            expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(1024 ** 2);
            expect(request.dependencyProjectId).toBe(direction === 'pull' ? projectId : undefined);
          }
          const totalBytes = baseline.files.reduce((sum, { size }) => sum + size, 0);
          expect(progress).toHaveBeenLastCalledWith({
            transcripts: {
              filesDone: baseline.files.length,
              filesTotal: baseline.files.length,
              bytesDone: totalBytes,
              bytesTotal: totalBytes,
              missing: baseline.missing,
              // The missing dependency referenced by both transcripts is counted
              // in both pull batches and once in the local push inventory.
              skipped: 1 + (baseline.skipped ?? 0) + (direction === 'pull' ? 1 : 0),
            },
          });
          expect(await readFile(files(receiver).path(shared), 'utf8')).toBe(marker);
        }
      } finally {
        calls.mockRestore();
        recorded.mockRestore();
      }
    },
  );

  it('rejects missing or excessive Content-Length and invalid path patterns through HTTP', async () => {
    for (const [path, length] of [
      [codex.path, String(1024 ** 3 + 1)],
      ['../secret', '0'],
    ] as const) {
      const response = await instances.host.app.inject({
        method: 'PUT',
        url: `/api/host/transcripts?provider=codex&path=${encodeURIComponent(path)}`,
        headers: { 'content-type': 'application/octet-stream', 'content-length': length },
        payload: '',
      });
      expect(response.statusCode).toBe(400);
    }
    const response = await fetch(
      `${instances.host.url}/api/host/transcripts?${new URLSearchParams(codex)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: Readable.from('body') as unknown as BodyInit,
        duplex: 'half',
      } as RequestInit,
    );
    expect(response.status).toBe(400);
    await response.text();
  });
});
