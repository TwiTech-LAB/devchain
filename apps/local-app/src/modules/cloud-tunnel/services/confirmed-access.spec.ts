import {
  createOperatorPermissionPolicy,
  createOperatorProgressPolicy,
  type OperatorScopedContext,
} from '@devchain/shared';
import { randomUUID } from 'node:crypto';
import { ConfirmedAccess, type AccessSettings } from './confirmed-access';

const homeInstanceId = randomUUID();
const progressVm = randomUUID();
const vm = (id = randomUUID(), tlsFingerprint = randomUUID()) => ({ id, tlsFingerprint });
type Options = {
  projects?: Record<string, string>;
  vms?: ReturnType<typeof vm>[];
  /** The cloud ID of a VM that is signed in. */
  signedIn?: Record<string, string>;
  control?: boolean;
  allowlist?: string[];
  codeReading?: boolean;
  link?: string | null;
  apps?: boolean;
  confirmDestructive?: boolean;
  helpers?: string[];
  /** The projects of one VM, for "Progress only" apps. */
  assigned?: string[];
  workspaces?: string[];
};
function settings({
  projects = { p1: 'one', p2: 'two' },
  vms = [],
  signedIn = {},
  control = true,
  allowlist = [],
  codeReading = true,
  link = 'a',
  apps = true,
  confirmDestructive = false,
  helpers = ['a', 'b'],
  assigned = ['p1', 'p2'],
  workspaces: ids = ['one', 'two', 'three'],
}: Options = {}): AccessSettings {
  const workspaces = ids.map((id) => ({ workspaceId: id, name: id }));
  const permissionPolicy = createOperatorPermissionPolicy({
    v: 1,
    accountId: 'owner',
    homeInstanceId,
    baseVersion: 'a'.repeat(64),
    controlEnabled: control,
    generation: 1,
    allowlist,
    workspaces,
    projects: Object.entries(projects).map(([projectId, workspaceId]) => ({
      projectId,
      workspaceId,
    })),
    assignments: Object.entries(signedIn).map(([remoteId, instanceId]) => ({
      remoteId,
      instanceId,
      projectIds: [],
    })),
  });
  const assignments = [{ remoteId: progressVm, instanceId: progressVm, projectIds: assigned }];
  return {
    assignments,
    announce: {
      publicEnabled: true,
      linkHash: link,
      tokenSha256: link,
      ...(apps && { permissionPolicy }),
      helperKids: helpers,
      progressPolicy: createOperatorProgressPolicy({
        v: 2,
        homeInstanceId,
        baseVersion: 'a'.repeat(64),
        allowlist,
        assignments,
      }),
    },
    allowlist,
    codeReading,
    confirmDestructive,
    vms,
  };
}
const context = (permission: 'operator.read' | 'operator.control', ...workspaceIds: string[]) => {
  const effective = workspaceIds.length ? { kind: 'selected', workspaceIds } : { kind: 'entire' };
  return { permission, policy: { effective } } as unknown as OperatorScopedContext;
};
const read = context('operator.read');
const full = context('operator.control');

describe('ConfirmedAccess', () => {
  it('holds nothing without a change', () => {
    const access = new ConfirmedAccess(settings());
    access.narrow(settings());
    expect(access.held(settings())).toBeUndefined();
    expect(access.allowsApp(full, '192.0.2.1')).toBe(true);
    expect(access.allowsLink('192.0.2.1')).toBe(true);
  });

  describe('the memory for a push to a VM', () => {
    const known = vm();
    const base = { allowlist: ['192.0.2.1'], vms: [known], codeReading: false };

    it.each<[string, Options]>([
      ['an address', { allowlist: ['192.0.2.1', '192.0.2.2'] }],
      ['a VM', { vms: [known, vm()] }],
      ['code reading', { codeReading: true }],
      ['a helper', { helpers: ['a', 'b', 'c'] }],
      [
        'a project',
        { projects: { p1: 'one', p2: 'two', p3: 'one' }, assigned: ['p1', 'p2', 'p3'] },
      ],
    ])('keeps the accepted progress after a change that only adds %s', (_name, more) => {
      const start = settings(base);
      const access = new ConfirmedAccess(start);
      access.narrow(settings({ ...base, ...more }));
      expect(access.unreducedProgress).toBe(start.announce.progressPolicy);
    });

    it.each<[string, Options, Options?]>([
      ['an address', { allowlist: ['192.0.2.2'] }],
      ['every address', { allowlist: ['192.0.2.1'] }, { allowlist: [] }],
      ['a VM', { vms: [] }],
      ['the certificate of a VM', { vms: [vm(known.id)] }],
      ['code reading', { codeReading: false }, { codeReading: true }],
      ['calls without a confirmation', { confirmDestructive: true }],
      ['a helper', { helpers: ['a', 'c'] }],
      ['the link', { link: null }],
      ['the old link', { link: 'b' }],
      ['Full', { control: false }],
      ['the apps', { apps: false }],
      ['a project', { projects: { p1: 'one' } }],
      ['a workspace of a project', { projects: { p1: 'one', p2: 'one' } }],
      ['a project of a VM', { assigned: ['p1'] }],
      ['a project of a VM for progress only', { assigned: ['p1'], apps: false }, { apps: false }],
    ])('forgets it for good after a change that takes away %s', (_name, less, start = {}) => {
      const access = new ConfirmedAccess(settings({ ...base, ...start }));
      expect(access.unreducedProgress).toBeDefined();
      access.narrow(settings({ ...base, ...start, ...less }));
      expect(access.unreducedProgress).toBeUndefined();
      access.narrow(settings({ ...base, ...start }));
      expect(access.unreducedProgress).toBeUndefined();
    });
  });

  describe('a right that was away for a moment', () => {
    const known = vm();
    const base = { allowlist: ['192.0.2.0/24', '2001:db8::/64'], vms: [known] };
    const off = ({ announce, ...rest }: AccessSettings) => ({
      ...rest,
      announce: {
        publicEnabled: false,
        linkHash: null,
        tokenSha256: null,
        version: announce.version,
      },
    });

    it.each<[string, 'all' | 'apps', Options | typeof off, Options?]>([
      ['Public access', 'all', off],
      ['code reading', 'all', { codeReading: false }],
      ['calls without a confirmation', 'all', { confirmDestructive: true }],
      ['an address', 'all', { allowlist: ['2001:db8::/64'] }],
      ['a part of a range', 'all', { allowlist: ['192.0.2.0/25', '2001:db8::/64'] }],
      ['every address', 'all', { allowlist: ['0.0.0.0/0', '::/0'] }, { allowlist: [] }],
      ['a helper', 'all', { helpers: ['a'] }],
      ['the link', 'all', { link: null }],
      ['the old link', 'all', { link: 'b' }],
      ['a VM', 'all', { vms: [] }],
      ['the certificate of a VM', 'all', { vms: [vm(known.id)] }],
      ['a project of a VM', 'all', { assigned: ['p1'] }],
      ['Full', 'apps', { control: false }],
      ['the apps', 'apps', { apps: false }],
      ['a project', 'apps', { projects: { p1: 'one' } }],
      ['a workspace of a project', 'apps', { projects: { p1: 'one', p2: 'one' } }],
      ['a workspace', 'apps', { workspaces: ['one', 'two'] }],
    ])('notices %s, and not the removal itself', (_name, who, less, start = {}) => {
      const from = settings({ ...base, ...start });
      const away =
        typeof less === 'function' ? less(from) : settings({ ...base, ...start, ...less });
      const access = new ConfirmedAccess(from);
      access.narrow(away);
      expect(access.wasAway(away)).toBeUndefined();
      expect(access.wasAway(from)).toBe(who);
      access.narrow(from);
      expect(access.wasAway(from)).toBe(who);
      expect(new ConfirmedAccess(from).wasAway(from)).toBeUndefined();
    });

    it.each<[string, Options, Options?]>([
      ['one more address', { allowlist: [...base.allowlist, '198.51.100.7'] }],
      ['a VM', { vms: [known, vm()] }],
      ['code reading', { codeReading: true }, { codeReading: false }],
      ['calls without a confirmation', { confirmDestructive: false }, { confirmDestructive: true }],
      ['a helper', { helpers: ['a', 'b', 'c'] }],
      ['Full', { control: true }, { control: false }],
      ['the apps', { apps: true }, { apps: false }],
      ['the link', { link: 'a' }, { link: null }],
      [
        'a project',
        { projects: { p1: 'one', p2: 'two', p3: 'one' }, assigned: ['p1', 'p2', 'p3'] },
      ],
    ])('is not %s that came and went', (_name, more, start = {}) => {
      const from = settings({ ...base, ...start });
      const access = new ConfirmedAccess(from);
      for (const now of [settings({ ...base, ...start, ...more }), from]) {
        access.narrow(now);
        expect(access.wasAway(now)).toBeUndefined();
      }
    });

    it.each<[string, string[], string[]]>([
      ['a larger range', base.allowlist, ['192.0.0.0/16', '2001:db8::/48']],
      ['every address', base.allowlist, []],
      ['another form', base.allowlist, ['::ffff:192.0.2.0/120', '2001:db8::/64']],
      ['a superfluous entry less', [...base.allowlist, '192.0.2.7'], base.allowlist],
    ])('costs one more update for a list that only looks smaller: %s', (_name, start, now) => {
      const from = settings({ ...base, allowlist: start });
      const access = new ConfirmedAccess(from);
      for (const next of [settings({ ...base, allowlist: now }), from]) {
        access.narrow(next);
        // The address works all the time, so the additional update stops nobody.
        expect(access.allowsAddress('192.0.2.7')).toBe(true);
        expect(access.allowsAddress('2001:db8::1')).toBe(true);
      }
      expect(access.wasAway(from)).toBe('all');
    });

    it('is not the end of the apps by the bridge', () => {
      const access = new ConfirmedAccess(settings());
      access.stopApps();
      expect(access.allowsApp(read, '192.0.2.1')).toBe(false);
      expect(access.wasAway(settings())).toBeUndefined();
      access.narrow(settings({ codeReading: false }));
      expect(access.wasAway(settings())).toBe('all');
    });
  });

  it('holds new projects, moved projects, new VMs and code reading', () => {
    const known = vm();
    const replaced = vm(known.id);
    const added = vm();
    const access = new ConfirmedAccess(settings({ vms: [known], codeReading: false }));
    const live = settings({
      projects: { p1: 'two', p2: 'two', p3: 'one' },
      vms: [replaced, added],
    });
    access.narrow(live);
    expect(access.held(live)).toEqual({
      projects: new Map([
        ['p1', ['one', 'two']],
        ['p3', []],
      ]),
      remoteIds: new Set([known.id, added.id]),
      code: true,
    });
  });

  it.each<[string, Options]>([
    ['Full', { control: false }],
    ['app access', { apps: false }],
    ['the address', { allowlist: ['198.51.100.7'] }],
  ])('does not give back %s after it was away', (_name, away) => {
    const access = new ConfirmedAccess(settings());
    access.narrow(settings(away));
    access.narrow(settings());
    expect(access.allowsApp(full, '192.0.2.1')).toBe(false);
    expect(access.allowsApp(read, '192.0.2.1')).toBe('control' in away);
  });

  it('does not give back a project, a VM or the link after it was away', () => {
    const known = vm();
    const access = new ConfirmedAccess(settings({ vms: [known] }));
    access.narrow(settings({ projects: { p2: 'three' }, link: null }));
    const live = settings({ vms: [known] });
    access.narrow(live);
    expect(access.held(live)).toMatchObject({
      projects: new Map([
        ['p1', []],
        ['p2', ['two', 'three']],
      ]),
      remoteIds: new Set([known.id]),
    });
    expect(access.allowsLink('192.0.2.1')).toBe(false);
  });

  it('goes on with a VM that signs in, signs out or gets a new cloud ID', () => {
    const known = vm();
    const access = new ConfirmedAccess(settings({ vms: [known] }));
    for (const instanceId of [randomUUID(), randomUUID()]) {
      const live = settings({ vms: [known], signedIn: { [known.id]: instanceId } });
      access.narrow(live);
      expect(access.held(live)).toBeUndefined();
    }
  });

  it('holds new VMs and code reading for the public link and helpers', () => {
    const known = vm();
    const added = vm();
    const live = settings({ vms: [known, added], apps: false });
    expect(ConfirmedAccess.heldFromAll(live)).toEqual({
      remoteIds: new Set([known.id, added.id]),
      code: true,
    });
    const access = new ConfirmedAccess(settings({ vms: [known], apps: false }));
    access.narrow(live);
    expect(ConfirmedAccess.heldFromAll(live, access)).toEqual({
      remoteIds: new Set([added.id]),
      code: false,
    });
    const off = settings({ vms: [known], codeReading: false });
    access.narrow(off);
    // Off is no right that waits, and on again is one.
    expect(ConfirmedAccess.heldFromAll(off, access).code).toBe(false);
    expect(ConfirmedAccess.heldFromAll(live, access).code).toBe(true);
  });

  it('stops an app that lost one of its workspaces, and nobody comes back after Public access off', () => {
    const access = new ConfirmedAccess(settings());
    const live = settings();
    live.announce.permissionPolicy!.workspaces.pop();
    access.narrow(live);
    access.narrow(settings());
    expect(access.allowsApp(context('operator.read', 'one', 'three'), '192.0.2.1')).toBe(false);
    expect(access.allowsApp(context('operator.read', 'one', 'two'), '192.0.2.1')).toBe(true);
    access.narrow({ ...live, announce: { ...live.announce, publicEnabled: false } });
    access.narrow(settings());
    expect(access.allowsAddress('192.0.2.1')).toBe(false);
  });

  it('opens nothing new for a call that already runs, except its own new project', () => {
    const access = new ConfirmedAccess(settings());
    const before = access.held(settings({ projects: { p1: 'one', p2: 'two', p3: 'one' } }));
    const moved = settings({ projects: { p1: 'two', p2: 'two', p3: 'one', p4: 'one' } });
    access.narrow(moved);
    const projects = new Map([
      ['p1', ['one', 'two']],
      ['p3', []],
    ]);
    expect(access.held(moved, before, (id) => id === 'p4')).toMatchObject({ projects });
    // The bridge accepts all of it, but a call from before that must not see more now.
    const newest = new ConfirmedAccess(moved);
    expect(newest.held(moved)).toBeUndefined();
    expect(newest.held(moved, before)).toEqual({ ...before, projects: new Map([['p3', []]]) });
  });

  it('lets a running call go on only if the next accepted settings allow it too', () => {
    const access = new ConfirmedAccess(settings());
    access.next = new ConfirmedAccess(settings());
    expect(access.allowsApp(full, '192.0.2.1')).toBe(true);
    access.next.narrow(settings({ control: false }));
    expect(access.allowsApp(full, '192.0.2.1')).toBe(false);
    expect(access.allowsApp(read, '192.0.2.1')).toBe(true);
  });
});
