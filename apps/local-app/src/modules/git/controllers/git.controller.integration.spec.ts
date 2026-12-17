import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMockTrack,
  createMockTrackWorktree,
  createTrackCheckoutFixture,
} from '../../../../test/factories/track';
import { NotFoundError } from '../../../common/errors/error-types';
import { AllExceptionsFilter } from '../../../common/filters/http-exception.filter';
import { GitController } from './git.controller';
import { GitService } from '../services/git.service';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';
import { FakeProcessExecutor } from '../../terminal/services/process-executor/fake-process-executor';

// The app filter maps working-folder errors to the status and code the client receives.
describe('Git HTTP responses', () => {
  let app: NestFastifyApplication;
  let executor: FakeProcessExecutor;
  let rootPath: string;
  const projectId = '550e8400-e29b-41d4-a716-446655440000';
  const trackId = '550e8400-e29b-41d4-a716-446655440001';
  const track = createMockTrack({ id: trackId, projectId });
  const checkout = createTrackCheckoutFixture();
  const trackUrl = `/api/git/working-tree?projectId=${projectId}&trackId=${trackId}`;
  const getTrack = jest.fn(async (id: string): Promise<typeof track> => {
    throw new NotFoundError('Track', id);
  });
  const listWorktrees = jest.fn();
  const getProject = jest.fn(async (id: string): Promise<{ id?: string; rootPath: string }> => {
    throw new NotFoundError('Project', id);
  });

  beforeAll(async () => {
    executor = new FakeProcessExecutor();
    const module = await Test.createTestingModule({
      controllers: [GitController],
      providers: [
        GitService,
        { provide: STORAGE_SERVICE, useValue: { getProject, getTrack, listWorktrees } },
        { provide: ProcessExecutor, useValue: executor },
      ],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
      logger: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    executor.reset();
    getProject.mockClear();
    rootPath = mkdtempSync(join(tmpdir(), 'devchain-git-http-'));
  });

  afterEach(async () => {
    rmSync(rootPath, { recursive: true, force: true });
    await checkout.cleanup();
  });

  afterAll(async () => app?.close());

  it('returns 400 for an option-like commit ref before running git', async () => {
    const query = new URLSearchParams({
      projectId,
      ref: '--output=/tmp/x',
    });
    const response = await app.inject({ method: 'GET', url: `/api/git/commits?${query}` });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBe('Git ref must not start with "-"');
    expect(getProject).not.toHaveBeenCalled();
    expect(executor.calls).toEqual([]);
  });

  it.each([
    ['commits', ''],
    ['branches', ''],
    ['tags', ''],
    ['diff', '&base=main&head=feature/test'],
    ['changed-files', '&base=main&head=feature/test'],
    ['working-tree', ''],
    ['working-tree', `&trackId=${trackId}`],
    ['commit/abcd', ''],
  ])('maps a missing project to 404 for GET /api/git/%s', async (route, extraQuery) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/git/${route}?projectId=${projectId}${extraQuery}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().message).toBe(`Project not found: ${projectId}`);
  });

  it.each(['unknown', 'another project'])('returns a track 404 for %s', async (kind) => {
    getProject.mockResolvedValueOnce({ id: projectId, rootPath });
    if (kind === 'another project')
      getTrack.mockResolvedValueOnce({ ...track, projectId: 'other' });
    const response = await app.inject(trackUrl);
    expect(response.statusCode).toBe(404);
    expect(response.json().message).toContain('Track');
    expect(response.json().message).toContain(trackId);
    expect(executor.calls).toEqual([]);
  });

  it.each([
    ['removing', 'TRACK_NOT_ACTIVE'],
    ['active', 'TRACK_CHECKOUT_MISSING'],
  ] as const)('returns 409 with %s track and no checkout', async (status, code) => {
    getProject.mockResolvedValueOnce({ id: projectId, rootPath });
    getTrack.mockResolvedValueOnce({ ...track, status });
    listWorktrees.mockResolvedValue([createMockTrackWorktree(track, join(rootPath, 'gone'))]);
    const response = await app.inject(trackUrl);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code });
    expect(executor.calls).toEqual([]);
  });

  it('fails a track read on Git error while Main still returns its other changes', async () => {
    mkdirSync(join(rootPath, '.git'));
    getProject.mockResolvedValueOnce({ id: projectId, rootPath });
    getTrack.mockResolvedValueOnce(track);
    listWorktrees.mockResolvedValueOnce([createMockTrackWorktree(track, await checkout.create())]);
    executor.enqueueResponse({ type: 'failure', exitCode: 128 });
    const failed = await app.inject(trackUrl);
    expect(failed.statusCode).toBe(500);
    expect(failed.json().code).toBe('io_error');

    executor.enqueueResponse(
      { type: 'failure', exitCode: 128 },
      { type: 'success' },
      { type: 'success' },
      { type: 'success', stdout: '1\t0\tmain.txt\n' },
      { type: 'success', stdout: 'M\tmain.txt\n' },
      { type: 'success', stdout: 'Main diff' },
    );
    getProject.mockResolvedValueOnce({ id: projectId, rootPath });
    const partial = await app.inject(`/api/git/working-tree?projectId=${projectId}`);
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toMatchObject({
      changes: { staged: [], unstaged: [{ path: 'main.txt' }] },
      diff: 'Main diff',
    });
  });

  it('maps a project without a git repository to 400 for GET /api/git/commits', async () => {
    getProject.mockResolvedValueOnce({ rootPath });
    const response = await app.inject({
      method: 'GET',
      url: `/api/git/commits?projectId=${projectId}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().message).toBe('Project is not a git repository');
  });

  it('returns commits from HEAD with the default page size', async () => {
    mkdirSync(join(rootPath, '.git'));
    getProject.mockResolvedValueOnce({ rootPath });
    const commit = {
      sha: 'abc123',
      message: 'Test commit',
      author: 'Test User',
      authorEmail: 'test@example.com',
      date: '2024-01-01T00:00:00Z',
    };
    executor.enqueueResponse({ type: 'success', stdout: Object.values(commit).join('\0') });

    const response = await app.inject({
      method: 'GET',
      url: `/api/git/commits?projectId=${projectId}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([commit]);
    expect(executor.calls).toEqual([
      expect.objectContaining({
        argv: [
          'git',
          '-c',
          'core.quotePath=false',
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          'log',
          '--format=%H%x00%s%x00%an%x00%ae%x00%aI',
          '-n50',
          'HEAD',
        ],
      }),
    ]);
  });
});
