import { SyncthingRestError } from '../../file-sync/syncthing-rest.client';
import { FolderPair } from '../sync/folder-pair';
import { FakeFolderPairSide } from '../sync/testing/fake-folder-pair-side';
import { waitForChangeBarrier } from './change-barrier';

const codeId = 'code:p';
const gitId = 'git:p';
const drift = 'refs/heads/receiver-only';
const failure = new Error('Could not read needed code files');

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

function observe(barrier: Promise<void>) {
  let finished = false;
  const outcome = barrier
    .catch((reason: unknown) => reason)
    .finally(() => {
      finished = true;
    });
  return { outcome, finished: () => finished };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function setup() {
  const home = new FakeFolderPairSide();
  const vm = new FakeFolderPairSide();
  for (const side of [home, vm]) {
    for (const kind of ['code', 'git'] as const) {
      await side.files.ensureFolder({
        projectId: 'p',
        kind,
        type: side === home ? 'receiveonly' : 'sendonly',
        peerDeviceId: (side === home ? vm : home).files.deviceId,
        ignores: [],
      });
    }
  }
  home.files.receiveOnlyChanges.set(gitId, { count: 1, sample: [drift] });
  const pair = new FolderPair(
    { home, vm },
    { fence: () => ({ expectedGeneration: 1, transitionId: null }) },
  );
  const caller = new AbortController();
  const wait = (needed: (id: string) => Promise<string[]>, sleep = async () => {}) =>
    waitForChangeBarrier({
      sequences: { [codeId]: 10, [gitId]: 20 },
      needed,
      pair,
      receiver: 'home',
      revertFolderId: gitId,
      signal: caller.signal,
      timeoutMs: 500,
      pollMs: 10,
      sleep,
    });
  return { home, vm, wait, caller };
}

// The in-memory pair exposes actual Revert dispatch while gates control the parallel reads.
describe('waitForChangeBarrier sibling failures', () => {
  it.each(['code failure', 'caller abort during drain'] as const)(
    'stops a Revert waiting for sender status and preserves the %s',
    async (outcome) => {
      const { home, vm, wait, caller } = await setup();
      const senderStarted = gate();
      const senderReply = gate();
      vm.scriptStatus(gitId, async (status) => {
        senderStarted.release();
        await senderReply.promise;
        return status;
      });
      const barrier = observe(
        wait(async (id) => {
          if (id === gitId) return [drift];
          await senderStarted.promise;
          throw failure;
        }),
      );

      await senderStarted.promise;
      await nextTurn();
      const returnedBeforeSender = barrier.finished();
      const cancelled = new Error('The caller cancelled during the drain');
      if (outcome === 'caller abort during drain') caller.abort(cancelled);
      senderReply.release();

      expect(await barrier.outcome).toBe(
        outcome === 'caller abort during drain' ? cancelled : failure,
      );
      await nextTurn();
      expect(returnedBeforeSender).toBe(false);
      expect(home.mutations).toEqual([]);
      expect(home.files.receiveOnlyChanges.has(gitId)).toBe(true);
    },
  );

  it('waits for a dispatched Revert before reporting the sibling failure', async () => {
    const { home, wait } = await setup();
    const dispatched = gate();
    const revertReply = gate();
    const revert = home.files.revertLocalChanges.bind(home.files);
    jest.spyOn(home.files, 'revertLocalChanges').mockImplementationOnce(async (id) => {
      dispatched.release();
      await revertReply.promise;
      await revert(id);
    });
    const barrier = observe(
      wait(async (id) => {
        if (id === gitId) return [drift];
        await dispatched.promise;
        throw failure;
      }),
    );

    await dispatched.promise;
    await nextTurn();
    const returnedBeforeRevert = barrier.finished();
    revertReply.release();

    expect(await barrier.outcome).toBe(failure);
    expect(returnedBeforeRevert).toBe(false);
    expect(home.files.receiveOnlyChanges.has(gitId)).toBe(false);
  });

  it('skips the receiver status read when its needed read ends after a sibling fails', async () => {
    const { home, wait } = await setup();
    const gitStarted = gate();
    const gitReply = gate();
    const barrier = observe(
      wait(async (id) => {
        if (id === codeId) {
          await gitStarted.promise;
          throw failure;
        }
        gitStarted.release();
        await gitReply.promise;
        return [drift];
      }),
    );

    await gitStarted.promise;
    await nextTurn();
    gitReply.release();

    expect(await barrier.outcome).toBe(failure);
    await nextTurn();
    expect(home.statusReads).toEqual([]);
  });

  it('propagates an unreadable Git error list before any Revert', async () => {
    const { home, wait } = await setup();
    const paused = new SyncthingRestError('folder is paused', {
      path: '/rest/folder/errors',
      status: 404,
    });
    home.scriptStatus(gitId, () => {
      throw paused;
    });
    await expect(wait(async (id) => (id === gitId ? [drift] : []))).rejects.toBe(paused);
    expect(home.statusReads).toEqual([{ folderId: gitId, options: { allErrors: true } }]);
    expect(home.mutations).toEqual([]);
  });

  it('keeps siblings polling when the Revert request is refused', async () => {
    const { home, wait } = await setup();
    const refused = gate();
    jest.spyOn(home.files, 'revertLocalChanges').mockImplementationOnce(async () => {
      refused.release();
      throw new SyncthingRestError('Revert refused', { path: '/rest/db/revert', status: 409 });
    });
    let polls = 0;
    await wait(
      async (id) => {
        if (polls > 0) return [];
        if (id === gitId) return [drift];
        await refused.promise;
        return ['code-change'];
      },
      async () => {
        polls += 1;
      },
    );

    expect(home.statusReads.map(({ folderId }) => folderId)).toEqual([gitId, codeId]);
    expect(polls).toBe(1);
    expect(home.mutations).toEqual([{ kind: 'revert', folderId: gitId, fence: undefined }]);
  });

  it('propagates the caller reason if cancellation interrupts the pause between polls', async () => {
    const { wait, caller } = await setup();
    const cancelled = new Error('The caller cancelled between polls');
    await expect(
      wait(
        async (id) => (id === codeId ? ['code-change'] : []),
        async () => {
          caller.abort(cancelled);
          throw new DOMException('The timer stopped', 'AbortError');
        },
      ),
    ).rejects.toBe(cancelled);
  });
});
