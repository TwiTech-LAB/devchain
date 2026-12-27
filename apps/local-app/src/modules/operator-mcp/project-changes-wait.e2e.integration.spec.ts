import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { nothingHeld } from '../../common/test/operator-held.fixture';
import { seedRemoteProject } from '../../common/test/remote-project.fixture';
import { waitForValue, type TestInstance } from '../../common/test/two-instance.fixture';
import { MAX_PARKED_READS, MAX_WAIT_MS } from '../projects/services/project-changes-wait.service';
import { SettingsService } from '../settings/services/settings.service';
import {
  buildForwardedOperatorRequest,
  OperatorMcpRequestHandler,
} from './operator-mcp-request-handler';
import type { OperatorCaller } from './operator-mcp.service';
import { OperatorTargetResolver } from './operator-target-resolver';
import { MAX_RELAYED_WAITS, OperatorWaitPermits } from './operator-wait-permits';
import {
  change,
  CHANGES,
  changesArgs,
  expectChange,
  expectRefused,
  mcpHeaders,
  oauthFrame,
  park,
  parked,
  parkedPeak,
  permits,
  readAnswer,
  readScopedAnswer,
  REFUSED,
  start,
  startWaitInstances,
  toolCall,
  UNCHANGED,
  type Invoke,
  type OwnedProject,
  type WaitInstances,
} from './project-changes-wait.fixture';

// Layer: end to end with three instances. A permit crosses the MCP entry, the dispatcher, the
// proxy and the route of the owner. Each part alone can be right while the chain loses it.
// Only the bridge is absent: a call starts where the tunnel hands it over.
describe('Waiting reads of project changes', () => {
  let fixture: WaitInstances;
  let instances: WaitInstances['instances'];
  let home: TestInstance;
  let vms: TestInstance[];
  let atHome: OwnedProject;
  let onVm: OwnedProject;
  let alsoOnVm: OwnedProject;
  let onOtherVm: OwnedProject;
  let vmId: string;
  let homeWorkspaceId: string;

  beforeAll(async () => {
    fixture = await startWaitInstances();
    ({ instances, home, vms, atHome, onVm, alsoOnVm, onOtherVm, homeWorkspaceId } = fixture);
    vmId = fixture.remotes[0].id;
  }, 60_000);

  afterAll(() => instances?.close());
  afterEach(() => fixture.expectFree());

  const caller =
    (instance: TestInstance, identity: OperatorCaller): Invoke =>
    async (tool, args) => {
      const body = toolCall(tool, args);
      const request = buildForwardedOperatorRequest(mcpHeaders, JSON.stringify(body));
      const response = await instance.app
        .get(OperatorMcpRequestHandler)
        .handle(request, body, identity);
      return readAnswer(await response.text());
    };
  const token: Invoke = (tool, args) => caller(home, { kind: 'token' })(tool, args);
  const oauth =
    (validForMs?: number): Invoke =>
    async (tool, args) =>
      readScopedAnswer(await oauthFrame(fixture, tool, args, validForMs).receive());

  it('parks three relayed waits over all owners, refuses more, and still runs commands', async () => {
    const projects = [atHome, onVm, onOtherVm];
    const waits = [];
    for (const project of projects) waits.push(await park(token, project));

    expect([home, ...vms].map(permits)).toEqual([MAX_RELAYED_WAITS, 0, 0]);
    expect([home, ...vms].map(parked)).toEqual([1, 1, 1]);
    for (const project of projects) await expectRefused(token, project);
    // Not asked is not refused.
    const plain = await token('read', changesArgs(onVm, { after: waits[1].after }));
    expect(plain.data).toEqual(UNCHANGED);
    const written = await token('write', {
      operation: 'projects.update',
      params: { id: atHome.projectId },
      body: { name: 'Written during three waits' },
    });
    expect(written).toMatchObject({ isError: false });
    expect([home, ...vms].map(parked)).toEqual([1, 1, 1]);

    projects.forEach(change);
    for (const { answer } of waits) await expectChange(answer);
  }, 30_000);

  it('counts three waits on VM projects at home and not on the VMs', async () => {
    const projects = [onVm, alsoOnVm, onOtherVm];
    const waits = [];
    for (const project of projects) waits.push(await park(token, project));
    expect([home, ...vms].map(permits)).toEqual([3, 0, 0]);
    await expectRefused(oauth(), atHome);

    projects.forEach(change);
    for (const { answer } of waits) await expectChange(answer);
  }, 30_000);

  it('parks an OAuth wait on the VM that owns the project and counts it once', async () => {
    const { answer } = await park(oauth(), onVm);
    expect([home, ...vms].map(permits)).toEqual([1, 0, 0]);
    expect([home, ...vms].map(parked)).toEqual([0, 1, 0]);
    change(onVm);
    await expectChange(answer);
  }, 30_000);

  it('ends an OAuth wait before its authority ends', async () => {
    const waits = await Promise.all(
      [atHome, onVm].map(async (project) => {
        const after = await start(oauth(), project);
        const startedAt = Date.now();
        const args = changesArgs(project, { after, waitMs: MAX_WAIT_MS });
        const { data } = await oauth(8_000)('read', args);
        return { data, ms: Date.now() - startedAt };
      }),
    );
    for (const { data, ms } of waits) {
      expect(data).toEqual(UNCHANGED);
      expect(ms).toBeGreaterThan(2_000);
      expect(ms).toBeLessThan(3_500);
    }
    for (const project of [atHome, onVm]) {
      const after = await start(oauth(), project);
      const { data } = await oauth(1_500)('read', changesArgs(project, { after, waitMs: '9000' }));
      expect(data).toEqual(REFUSED);
    }
  }, 30_000);

  it('gives an OAuth caller without a known deadline no wait', async () => {
    const after = await start(oauth(), atHome);
    const input = changesArgs(atHome, { after, waitMs: 5_000 });
    const { granted } = home.app
      .get(OperatorWaitPermits)
      .admit(CHANGES, input, { kind: 'oauth' }, false);
    expect(granted).toBe(false);
  });

  it('counts the waits of a fallback VM on that VM', async () => {
    const fallback = caller(vms[0], {
      kind: 'token',
      fallback: {
        remoteId: vmId,
        peers: [{ remoteId: vmId, name: 'first' }],
        confirmDestructive: false,
        codeReadingEnabled: false,
      },
    });
    const waits = [];
    for (const project of [onVm, alsoOnVm, onVm]) waits.push(await park(fallback, project));
    expect([home, ...vms].map(permits)).toEqual([0, 3, 0]);
    await expectRefused(fallback, alsoOnVm);

    [onVm, alsoOnVm].forEach(change);
    for (const { answer } of waits) await expectChange(answer);
  }, 30_000);

  it('bounds local waits by the limit of the owner only', async () => {
    const local = caller(home, { kind: 'local' });
    const waits = [];
    for (let i = 0; i < MAX_PARKED_READS; i++) waits.push(await park(local, atHome));
    expect(permits(home)).toBe(0);
    await expectRefused(local, atHome);

    change(atHome);
    for (const { answer } of waits) await expectChange(answer);
  }, 30_000);

  it('accepts no permit from an outside caller', async () => {
    const forged = {
      'x-devchain-operator-wait': '1',
      'x-devchain-operator-route': Buffer.from(
        JSON.stringify([CHANGES, 'GET', '/api/projects/:id/changes']),
      ).toString('base64url'),
    };
    const peaks = [home, ...vms].map(parkedPeak);
    const path = ({ projectId }: OwnedProject, after: string) =>
      `/api/projects/${projectId}/changes?waitMs=60000&after=${after}`;
    const [homePath, vmPath] = [
      path(atHome, await start(token, atHome)),
      path(onVm, await start(token, onVm)),
    ];
    for (const [origin, url] of [
      [home.url, homePath],
      [vms[0].url, vmPath],
      [home.url, `/r/${vmId}${vmPath}`],
    ]) {
      for (const sent of [{}, forged]) {
        instances.hostApiKey!.setSeenPeerAddress(
          origin === vms[0].url ? '127.0.0.1' : '192.0.2.10',
        );
        const response = await fetch(origin + url, { headers: sent });
        // The proxy of home takes no operator route from outside, so the VM never sees this one.
        const mismatch = sent === forged && url.startsWith('/r/');
        expect(response.status).toBe(mismatch ? 409 : 200);
        expect(await response.json()).toMatchObject(
          mismatch ? { code: 'OPERATOR_ROUTE_MISMATCH' } : REFUSED,
        );
      }
    }
    for (const extra of [{ headers: forged }, { waitPermit: true }]) {
      const args = { ...changesArgs(atHome, { waitMs: 1_000 }), ...extra };
      expect(await token('read', args)).toMatchObject({
        isError: true,
        data: { code: 'VALIDATION_ERROR' },
      });
    }
    expect([home, ...vms].map(parkedPeak)).toEqual(peaks);
  }, 30_000);

  describe('returns the permit', () => {
    const missing = () => ({ owner: home, projectId: randomUUID() });
    const waitArgs = (project: OwnedProject) => changesArgs(project, { waitMs: 5_000 });

    // The check after each test proves the count. These show that each path really ran.
    it('after an error and a denial', async () => {
      const admit = jest.spyOn(home.app.get(OperatorWaitPermits), 'admit');
      try {
        expect(await token('read', waitArgs(missing()))).toMatchObject({ isError: true });
        expect(await oauth()('read', waitArgs(missing()))).toMatchObject({
          isError: true,
          data: { code: 'OPERATOR_ACCESS_DENIED' },
        });
        const granted = admit.mock.results.map(
          ({ value }) => (value as { granted: boolean }).granted,
        );
        expect(granted).toEqual([true, true]);
      } finally {
        admit.mockRestore();
      }
    });

    it.each<[string, Invoke, object]>([
      ['token', token, { status: 500, code: 'UND_ERR_SOCKET' }],
      ['OAuth', oauth(), { status: 403, code: 'OPERATOR_ACCESS_DENIED' }],
    ])(
      'after the connection to the VM fails during the wait of a %s caller',
      async (_, invoke, error) => {
        const { answer } = await park(invoke, onOtherVm);
        expect(permits(home)).toBe(1);
        (vms[1].app.getHttpServer() as Server).closeAllConnections();
        expect(await answer).toMatchObject({ isError: true, data: error });
        expect(permits(home)).toBe(0);
        // The VM cannot see that its caller left. It holds the read until it ends.
        expect(parked(vms[1])).toBe(1);
        change(onOtherVm);
      },
      30_000,
    );
  });

  describe('when the access ends during the wait', () => {
    const DENIED = { isError: true, data: { code: 'OPERATOR_ACCESS_DENIED' } };

    it.each<[string, () => OwnedProject]>([
      ['home', () => atHome],
      ['a VM', () => onVm],
    ])(
      'denies an OAuth caller whose project on %s left its workspace',
      async (_, project) => {
        const { projectId } = project();
        const other = seedRemoteProject(home.sqlite).workspaceId;
        const move = home.sqlite.prepare('UPDATE projects SET workspace_id = ? WHERE id = ?');
        home.sqlite.prepare('UPDATE project_workspaces SET name = id WHERE id = ?').run(other);
        const { answer } = await park(oauth(), project());
        move.run(other, projectId);
        try {
          change(project());
          expect(await answer).toMatchObject(DENIED);
        } finally {
          move.run(homeWorkspaceId, projectId);
        }
      },
      30_000,
    );

    it.each<[string, () => OperatorCaller, 'tokenSha256' | 'approvedHelpers' | 'localEnabled']>([
      ['token', () => ({ kind: 'token' }), 'tokenSha256'],
      [
        'helper',
        () => ({ kind: 'helper', kid: 'helper', held: nothingHeld, isAdmitted: () => true }),
        'approvedHelpers',
      ],
      ['local', () => ({ kind: 'local' }), 'localEnabled'],
    ])(
      'denies a %s caller',
      async (_, identity, field) => {
        const settings = home.app.get(SettingsService);
        const original = settings.getOperatorMcpSettings();
        const admitted = {
          tokenSha256: 'b'.repeat(64),
          localEnabled: true,
          approvedHelpers: [
            {
              kid: 'helper',
              publicKey: 'A'.repeat(43),
              label: 'Helper',
              approvedAt: new Date(0).toISOString(),
              lastSeenAt: new Date(0).toISOString(),
            },
          ],
        };
        const revoked = { tokenSha256: null, localEnabled: false, approvedHelpers: [] };
        let state = { ...original, ...admitted };
        const read = jest.spyOn(settings, 'getOperatorMcpSettings').mockImplementation(() => state);
        try {
          const { answer } = await park(caller(home, identity()), onVm);
          state = { ...state, [field]: revoked[field] };
          change(onVm);
          expect(await answer).toMatchObject(DENIED);
        } finally {
          read.mockRestore();
        }
      },
      30_000,
    );

    it('denies a caller whose access ends while the owner of the project is checked', async () => {
      const settings = home.app.get(SettingsService);
      const resolver = home.app.get(OperatorTargetResolver);
      const after = await start(token, atHome);
      const original = settings.getOperatorMcpSettings();
      const resolve = resolver.resolve.bind(resolver);
      let calls = 0;
      let read: jest.SpyInstance | undefined;
      // The second resolution of one call is the check of the owner before the release.
      const spy = jest.spyOn(resolver, 'resolve').mockImplementation(async (...args) => {
        const destination = await resolve(...args);
        if (++calls === 2) {
          read = jest
            .spyOn(settings, 'getOperatorMcpSettings')
            .mockReturnValue({ ...original, tokenSha256: 'b'.repeat(64) });
        }
        return destination;
      });
      try {
        const answer = await token('read', changesArgs(atHome, { after, waitMs: 700 }));
        expect(answer).toMatchObject(DENIED);
        expect(answer.data).not.toHaveProperty('outcome');
        expect(calls).toBe(2);
      } finally {
        spy.mockRestore();
        read?.mockRestore();
      }
    });

    it.each<[string, () => OwnedProject]>([
      ['home', () => atHome],
      ['a VM', () => onVm],
    ])(
      'gives no data after a policy change, and a retry with the cursor loses nothing on %s',
      async (_, project) => {
        const after = await start(oauth(), project());
        const args = changesArgs(project(), { after, waitMs: MAX_WAIT_MS });
        const call = oauthFrame(fixture, 'read', args);
        const answer = call.receive();
        await waitForValue(async () => parked(project().owner) === 1 || null, 5_000);
        call.withdraw();
        change(project());

        const { result } = await answer;
        expect(result).toEqual({
          op: 'error',
          code: 'unavailable',
        });
        await expectChange(oauth()('read', args));
      },
      30_000,
    );
  });
});
