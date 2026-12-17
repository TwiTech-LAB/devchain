import { Test } from '@nestjs/testing';
import { createTestDatabase } from '../../common/test/test-database.helper';
import { DB_CONNECTION } from '../storage/db/db.provider';
import type { RemoteOperation } from '../storage/models/domain.models';
import type { GitCoordinatorRecord } from './git-coordinator/git-coordinator.dto';
import { GitOwnerStore } from './git-owner.store';
import type { GitOwnerVerdict } from './git-owner.store';
import { AttachOperation } from './operations/attach.operation';
import { DetachOperation } from './operations/detach.operation';
import type { RemoteOperationDefinition } from './operations/remote-operation.types';

type OwnerState = Pick<GitCoordinatorRecord, 'owner' | 'generation'>;
const forcedReclaim = { fromGeneration: 3, at: 10, homeName: 'previous-name' };
const coordinatorRecord = (
  record: OwnerState & Partial<GitCoordinatorRecord>,
): GitCoordinatorRecord => ({
  homeName: 'current-name',
  homeWrites: {},
  checkpoint: null,
  vmHolds: {},
  transition: null,
  ...record,
});

// Real SQLite proves durable ownership and cleanup through the bind/unbind steps.
describe('Git owner persistence', () => {
  let database: ReturnType<typeof createTestDatabase>;
  let owner: GitOwnerStore;

  beforeEach(async () => {
    database = createTestDatabase();
    const module = await Test.createTestingModule({
      providers: [GitOwnerStore, { provide: DB_CONNECTION, useValue: database.db }],
    }).compile();
    owner = module.get(GitOwnerStore);
  });

  afterEach(() => database.sqlite.close());

  it('persists PC ownership across store recreation and deletes VM/default entries independently', () => {
    expect(owner.get('p')).toBe('vm');
    const home = coordinatorRecord({ owner: 'home', generation: 0 });
    owner.commitSettled('p', home);
    owner.commitSettled('other', home);
    const reopened = new GitOwnerStore(database.db);
    expect(reopened.get('p')).toBe('home');
    reopened.commitSettled('p', coordinatorRecord({ owner: 'vm', generation: 0 }));
    expect(owner.get('p')).toBe('vm');
    expect(owner.get('other')).toBe('home');
    const row = database.sqlite
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get('remotes.gitOwner') as { value: string };
    expect(JSON.parse(row.value)).toEqual({ other: { owner: 'home', generation: 0 } });
    owner.clear('other');
    owner.clear('other');
    expect(reopened.get('other')).toBe('vm');
  });

  it('caches the VM generation for fences, reads the earlier format and counts real changes', () => {
    database.sqlite
      .prepare(
        "INSERT INTO settings (id, key, value, created_at, updated_at) VALUES ('id', 'remotes.gitOwner', ?, 'now', 'now')",
      )
      .run(JSON.stringify({ p: 'home' }));
    expect([owner.get('p'), owner.generation('p')]).toEqual(['home', 0]);
    const revision = owner.revision('p');
    owner.commitSettled('p', coordinatorRecord({ owner: 'vm', generation: 3 }));
    expect(new GitOwnerStore(database.db).fence('p')).toEqual({
      expectedGeneration: 3,
      transitionId: null,
    });
    const home = coordinatorRecord({ owner: 'home', generation: 3 });
    owner.commitSettled('p', home);
    expect(owner.generation('p')).toBe(3);
    owner.commitSettled('p', home);
    expect(owner.revision('p')).toBe(revision + 2);
  });

  // SQLite lets this table distinguish a skipped write from rewriting the same cache value.
  it.each<{
    name: string;
    cache: OwnerState | 'home' | null;
    record: OwnerState & Partial<Pick<GitCoordinatorRecord, 'forcedReclaim' | 'transition'>>;
    verdict: GitOwnerVerdict;
    follows: boolean;
  }>([
    {
      name: 'handover takes priority over an exact match',
      cache: null,
      record: {
        owner: 'vm',
        generation: 0,
        transition: { kind: 'handover', phase: 'draining', id: 'handover', lease: 10 },
      },
      verdict: { type: 'transition', kind: 'handover', phase: 'draining' },
      follows: false,
    },
    {
      name: 'reclaim transition takes priority over a newer VM generation',
      cache: { owner: 'vm', generation: 3 },
      record: {
        owner: 'vm',
        generation: 4,
        forcedReclaim,
        transition: { kind: 'reclaim', phase: 'sending', id: 'reclaim', lease: null },
      },
      verdict: { type: 'transition', kind: 'reclaim', phase: 'sending' },
      follows: false,
    },
    {
      name: 'VM agrees with the default cache',
      cache: null,
      record: { owner: 'vm', generation: 0 },
      verdict: 'in_sync',
      follows: false,
    },
    {
      name: 'home agrees with the cache',
      cache: { owner: 'home', generation: 2 },
      record: { owner: 'home', generation: 2 },
      verdict: 'in_sync',
      follows: false,
    },
    {
      name: 'legacy home format reads as home at generation zero',
      cache: 'home',
      record: { owner: 'vm', generation: 0 },
      verdict: 'legacy_home',
      follows: false,
    },
    {
      name: 'VM and home cache match generations above zero',
      cache: { owner: 'home', generation: 2 },
      record: { owner: 'vm', generation: 2 },
      verdict: 'legacy_home',
      follows: false,
    },
    {
      name: 'home record and VM cache match generations',
      cache: { owner: 'vm', generation: 2 },
      record: { owner: 'home', generation: 2 },
      verdict: 'home_ahead',
      follows: false,
    },
    {
      name: 'home record is newer than the home cache',
      cache: { owner: 'home', generation: 2 },
      record: { owner: 'home', generation: 3 },
      verdict: 'home_ahead',
      follows: false,
    },
    {
      name: 'home record is older than the home cache',
      cache: { owner: 'home', generation: 3 },
      record: { owner: 'home', generation: 2 },
      verdict: 'home_ahead',
      follows: false,
    },
    {
      name: 'VM reclaimed from a home cache without a forced reclaim marker',
      cache: { owner: 'home', generation: 2 },
      record: { owner: 'vm', generation: 3 },
      verdict: 'vm_reclaimed',
      follows: false,
    },
    {
      name: 'VM cache predates the forced reclaim origin',
      cache: { owner: 'vm', generation: 2 },
      record: { owner: 'vm', generation: 4, forcedReclaim },
      verdict: 'vm_reclaimed',
      follows: false,
    },
    {
      name: 'VM cache is at the forced reclaim origin despite a different home name',
      cache: { owner: 'vm', generation: 3 },
      record: { owner: 'vm', generation: 4, forcedReclaim },
      verdict: 'vm_reclaimed',
      follows: false,
    },
    {
      name: 'VM cache is newer than the stale forced reclaim origin',
      cache: { owner: 'vm', generation: 4 },
      record: { owner: 'vm', generation: 5, forcedReclaim },
      verdict: 'vm_moved',
      follows: true,
    },
    {
      name: 'VM moved ahead without a forced reclaim marker',
      cache: null,
      record: { owner: 'vm', generation: 1 },
      verdict: 'vm_moved',
      follows: true,
    },
    {
      name: 'VM record is behind a VM cache',
      cache: { owner: 'vm', generation: 2 },
      record: { owner: 'vm', generation: 1 },
      verdict: 'vm_behind',
      follows: true,
    },
    {
      name: 'VM record is behind a home cache',
      cache: { owner: 'home', generation: 2 },
      record: { owner: 'vm', generation: 1 },
      verdict: 'vm_behind',
      follows: false,
    },
  ])('classifies and applies cache writers when $name', ({ cache, record, verdict, follows }) => {
    const vm = coordinatorRecord(record);
    if (cache !== null) {
      database.sqlite
        .prepare(
          "INSERT INTO settings (id, key, value, created_at, updated_at) VALUES ('id', 'remotes.gitOwner', ?, 'now', 'now')",
        )
        .run(JSON.stringify({ follow: cache, commit: cache }));
    }
    const initial =
      cache === 'home'
        ? { owner: 'home', generation: 0 }
        : (cache ?? {
            owner: 'vm',
            generation: 0,
          });
    const settled = { owner: vm.owner, generation: vm.generation };
    const readOwner = (id: string): OwnerState => ({
      owner: owner.get(id),
      generation: owner.generation(id),
    });
    const changes = database.sqlite.prepare('SELECT total_changes()').pluck();

    const beforeFollow = changes.get();
    expect(owner.verdict('follow', vm)).toStrictEqual(verdict);
    expect(changes.get()).toBe(beforeFollow);

    expect(owner.followVm('follow', vm)).toStrictEqual(verdict);
    expect(readOwner('follow')).toEqual(follows ? settled : initial);
    expect(owner.revision('follow')).toBe(follows ? 1 : 0);
    if (!follows) expect(changes.get()).toBe(beforeFollow);

    if (vm.transition !== null) {
      const beforeCommit = changes.get();
      expect(() => owner.commitSettled('commit', vm)).toThrow(/transition/);
      expect(readOwner('commit')).toEqual(initial);
      expect(owner.revision('commit')).toBe(0);
      expect(changes.get()).toBe(beforeCommit);
    } else {
      const changed = settled.owner !== initial.owner || settled.generation !== initial.generation;
      owner.commitSettled('commit', vm);
      expect(readOwner('commit')).toEqual(settled);
      expect(owner.revision('commit')).toBe(changed ? 1 : 0);
      owner.commitSettled('commit', vm);
      expect(owner.revision('commit')).toBe(changed ? 1 : 0);
    }
  });

  it.each(['bind_remote', 'unbind'] as const)('clears saved ownership at %s', async (stepId) => {
    owner.commitSettled('p', coordinatorRecord({ owner: 'home', generation: 0 }));
    const unused = {} as never;
    let connected = false;
    const bindings = {
      update: async () => {
        connected = true;
      },
      delete: async () => {
        connected = false;
      },
    };
    const instance: RemoteOperationDefinition =
      stepId === 'bind_remote'
        ? new AttachOperation(
            unused,
            bindings as never,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            unused,
            owner,
            {} as never,
            { pushNow: async () => undefined } as never,
            { pushNow: async () => undefined } as never,
            { prepareConnect: async () => undefined } as never,
            {} as never,
          )
        : new DetachOperation(
            unused,
            bindings as never,
            unused,
            unused,
            unused,
            { stop: async () => undefined } as never,
            unused,
            unused,
            unused,
            unused,
            owner,
            {} as never,
            {} as never,
            unused,
          );
    const step = instance.steps.find((candidate) => candidate.id === stepId)!;
    await step.run({
      operation: { projectId: 'p' } as RemoteOperation,
      details: { importCursor: 'cursor' },
      progress: async () => undefined,
    } as Parameters<typeof step.run>[0]);
    expect(connected).toBe(stepId === 'bind_remote');
    expect(owner.get('p')).toBe('vm');
  });
});
