import { NotFoundError } from '../../../common/errors/error-types';
import type {
  RemoteOperation,
  RemoteOperationKind,
  RemoteOperationStep,
  UpdateRemoteOperation,
} from '../../storage/models/domain.models';
import { AttachOperation } from './attach.operation';
import { ClaimOperation } from './claim.operation';
import { CreateVmOperation } from './create-vm.operation';
import { DestroyVmOperation } from './destroy-vm.operation';
import { DetachOperation } from './detach.operation';
import { DisconnectAllOperation } from './disconnect-all.operation';
import { ForceSyncOperation } from './force-sync.operation';
import { InstallHostOperation } from './install-host.operation';
import { RemoteOperationRunner } from './remote-operation.runner';
import type { RemoteOperationDefinition } from './remote-operation.types';
import { RemoteOperationsService } from './remote-operations.service';
import { ResetVmOperation } from './reset-vm.operation';
import { ShareFolderOperation } from './share-folder.operation';
import { UpdateHostOperation } from './update-host.operation';
import { UpdateLoginsOperation } from './update-logins.operation';

const unused = {} as never;

type State = RemoteOperation['state'];

function step(id: string, state: RemoteOperationStep['state']): RemoteOperationStep {
  return {
    id,
    label: id,
    state,
    startedAt: state === 'pending' || state === 'skipped' ? null : '2026-01-01T00:00:00.000Z',
    endedAt: null,
    error: null,
  };
}

interface Stage {
  steps?: RemoteOperationStep[];
  details?: Record<string, unknown>;
}

/** Each kind just before and just after the point its own rule refuses Cancel. */
const LIMITS: Array<{
  kind: RemoteOperationKind;
  before: Stage;
  after: Stage;
  /** Whether Cancel is accepted after the limit. */
  accepted: Record<'running' | 'failed', boolean>;
}> = [
  ...(
    [
      ['attach', 'bind_remote'],
      ['claim', 'claim'],
      ['create_vm', 'claim_claim'],
      ['install_host', 'claim_claim'],
      ['destroy_vm', 'destroy'],
      ['detach', 'host_release'],
      ['detach', 'unbind'],
      ['reset_vm', 'detach:0:host_release'],
      ['reset_vm', 'destroy'],
      ['force_sync', 'force_copy'],
      ['update_host', 'update'],
      ['update_host', 'docker'],
    ] as const
  ).map(([kind, id]) => ({
    kind,
    before: { steps: [step(id, 'pending')] },
    after: { steps: [step(id, 'running')] },
    accepted: { running: false, failed: false },
  })),
  // A failed delete step stops Cancel only after a delete was attempted.
  ...(
    [
      ['destroy_vm', 'destroyAttempted'],
      ['reset_vm', 'oldDestroyAttempted'],
    ] as const
  ).map(([kind, attempted]) => ({
    kind,
    before: { steps: [step('destroy', 'failed')] },
    after: { steps: [step('destroy', 'failed')], details: { [attempted]: true } },
    accepted: { running: false, failed: false },
  })),
  {
    // Only this Destroy still names the clone that it took over.
    kind: 'destroy_vm',
    before: { steps: [step('destroy', 'pending')], details: { targetVmid: 102 } },
    after: { steps: [step('destroy', 'failed')], details: { targetVmid: 102 } },
    accepted: { running: false, failed: false },
  },
  {
    kind: 'update_logins',
    before: {},
    after: { details: { applyStarted: true } },
    accepted: { running: false, failed: false },
  },
  {
    // A failed share always accepts Cancel, so a lasting failure cannot hold the share.
    kind: 'share_folder',
    before: { steps: [step('copy', 'running')] },
    after: { steps: [step('copy', 'done')] },
    accepted: { running: false, failed: true },
  },
  {
    kind: 'disconnect_all',
    before: { steps: [step('preflight', 'pending')] },
    after: { steps: [step('disconnect:0', 'running')] },
    accepted: { running: true, failed: true },
  },
];

describe('RemoteOperationRunner cancellable', () => {
  const rows = new Map<string, RemoteOperation>();
  const storage = {
    async getRemoteOperation(id: string): Promise<RemoteOperation> {
      const row = rows.get(id);
      if (!row) throw new NotFoundError('Remote operation', id);
      return structuredClone(row);
    },
    async updateRemoteOperation(id: string, data: UpdateRemoteOperation) {
      const { expectedState: _expected, ...patch } = structuredClone(data);
      rows.set(id, { ...rows.get(id)!, ...patch });
      return structuredClone(rows.get(id)!);
    },
    async createRemoteOperation(data: Omit<RemoteOperation, 'state'>) {
      const row = { ...data, id: 'op', state: 'running' as const, createdAt: '', updatedAt: '' };
      rows.set(row.id, row);
      return structuredClone(row);
    },
    async listRemoteOperations() {
      return [...rows.values()].map((row) => structuredClone(row));
    },
  };
  const broadcaster = { broadcastEvent: jest.fn() };

  const claim = new ClaimOperation(unused, unused, unused, unused, unused, unused, unused);
  const attach = new AttachOperation(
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
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
  );
  const detach = new DetachOperation(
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
    unused,
    unused,
    unused,
  );
  const updateHost = new UpdateHostOperation(unused, unused, unused);
  const createVm = new CreateVmOperation(unused, unused, unused, claim, unused);
  const resetVm = new ResetVmOperation(
    unused,
    unused,
    unused,
    detach,
    createVm,
    attach,
    unused,
    unused,
    unused,
    unused,
  );
  const destroyVm = new DestroyVmOperation(unused, unused, unused, unused, unused);
  const installHost = new InstallHostOperation(unused, unused, unused, claim, unused);
  const updateLogins = new UpdateLoginsOperation(unused, unused, unused, unused, claim, unused);
  const forceSync = new ForceSyncOperation(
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
  );
  const disconnectAll = new DisconnectAllOperation(unused, unused);
  const shareFolder = new ShareFolderOperation(unused, unused, unused);
  const definitions: RemoteOperationDefinition[] = [
    attach,
    claim,
    createVm,
    destroyVm,
    detach,
    disconnectAll,
    forceSync,
    installHost,
    resetVm,
    shareFolder,
    updateHost,
    updateLogins,
  ];

  let runner: RemoteOperationRunner;
  let service: RemoteOperationsService;

  beforeEach(() => {
    rows.clear();
    broadcaster.broadcastEvent.mockClear();
    for (const definition of definitions) {
      jest.spyOn(definition, 'rollback').mockResolvedValue(undefined);
    }
    runner = new RemoteOperationRunner(
      storage as never,
      broadcaster,
      attach,
      detach,
      claim,
      updateHost,
      createVm,
      resetVm,
      destroyVm,
      installHost,
      updateLogins,
      forceSync,
      disconnectAll,
      shareFolder,
    );
    // Only the storage and the runner take part in reading and cancelling.
    const Service = RemoteOperationsService as unknown as new (
      ...args: unknown[]
    ) => RemoteOperationsService;
    service = new Service(storage, runner);
  });

  afterEach(() => jest.restoreAllMocks());

  function seed(kind: string, state: State, stage: Stage = {}, id = 'op'): void {
    rows.set(id, {
      id,
      kind: kind as RemoteOperationKind,
      remoteId: 'remote-1',
      projectId: null,
      state,
      steps: stage.steps ?? [],
      details: stage.details ?? {},
      createdAt: '',
      updatedAt: '',
    });
  }

  /** What the reply states, beside what a Cancel request then does. */
  async function statedAndAccepted(id = 'op') {
    const stated = (await service.get(id)).cancellable;
    const accepted = await service.cancel(id).then(
      () => true,
      () => false,
    );
    return { stated, accepted };
  }

  it('covers every operation kind', () => {
    expect(new Set(LIMITS.map((limit) => limit.kind))).toEqual(
      new Set(definitions.map((definition) => definition.kind)),
    );
  });

  describe.each(['running', 'failed'] as const)('a %s operation', (state) => {
    it.each(LIMITS)(
      '$kind states exactly what Cancel does around its limit',
      async ({ kind, before, after, accepted }) => {
        seed(kind, state, before);
        expect(await statedAndAccepted()).toEqual({ stated: true, accepted: true });

        seed(kind, state, after);
        expect(await statedAndAccepted()).toEqual({
          stated: accepted[state],
          accepted: accepted[state],
        });
      },
    );
  });

  it.each([
    ['detach', 'done'],
    ['detach', 'cancelled'],
    ['git_owner', 'done'],
    ['git_owner', 'running'],
    ['git_owner', 'failed'],
  ] as const)('a %s operation that is %s cannot be cancelled', async (kind, state) => {
    seed(kind, state);
    expect(await statedAndAccepted()).toEqual({ stated: false, accepted: false });
  });

  it.each(['running', 'failed'] as const)(
    'a child of a %s Disconnect all cannot be cancelled on its own',
    async (parentState) => {
      seed('disconnect_all', parentState, { details: { projects: [] } }, 'parent');
      seed('detach', 'failed', { details: { parentOperationId: 'parent' } });

      expect(await statedAndAccepted()).toEqual({ stated: false, accepted: false });
    },
  );

  it('keeps the value on live updates and refuses a Cancel that arrives past the limit', async () => {
    let releaseWait!: () => void;
    let releaseRemoval!: () => void;
    let removing!: () => void;
    const waiting = new Promise<void>((done) => (releaseWait = done));
    const removal = new Promise<void>((done) => (releaseRemoval = done));
    const removalStarted = new Promise<void>((done) => (removing = done));
    jest.replaceProperty(detach, 'steps', [
      { id: 'quiet', label: 'Wait', run: () => waiting },
      {
        id: 'host_release',
        label: 'Remove the VM copy',
        run: () => {
          removing();
          return removal;
        },
      },
    ]);
    jest.spyOn(detach, 'stepsFor').mockImplementation(() => detach.steps);
    const published = () =>
      broadcaster.broadcastEvent.mock.calls.map(([, , payload]) => payload.cancellable);

    const started = await runner.start({
      kind: 'detach',
      remoteId: 'remote-1',
      projectId: 'project-1',
      details: {},
    });
    expect(started.cancellable).toBe(true);
    releaseWait();
    await removalStarted;

    const before = structuredClone(rows.get(started.id));
    await expect(service.cancel(started.id)).rejects.toMatchObject({
      details: { code: 'REMOTE_OPERATION_NOT_CANCELLABLE' },
    });
    expect(rows.get(started.id)).toEqual(before);
    expect(detach.rollback).not.toHaveBeenCalled();

    releaseRemoval();
    await runner.whenIdle(started.id);
    // Created, the wait running and done, then the removal running, done, and the operation done.
    expect(published()).toEqual([true, true, true, false, false, false]);
  });

  it.each([
    ['quiet', true, 'Cancelling the operation failed; it can be cancelled again.'],
    [
      'host_release',
      false,
      'Cancelling the operation failed. The remote copy is already being removed; the detach must finish.',
    ],
  ])(
    'says what is possible when the clean-up of a Cancel fails after the step %s',
    async (id, cancellable, message) => {
      let release!: () => void;
      let enter!: () => void;
      const released = new Promise<void>((done) => (release = done));
      const entered = new Promise<void>((done) => (enter = done));
      const run = () => {
        enter();
        return released;
      };
      jest.replaceProperty(detach, 'steps', [{ id, label: id, run }]);
      jest.spyOn(detach, 'stepsFor').mockImplementation(() => detach.steps);
      jest.spyOn(detach, 'interrupt').mockResolvedValue(undefined);
      jest.spyOn(detach, 'rollback').mockRejectedValueOnce(new Error('clean-up failed'));
      const started = await runner.start({
        kind: 'detach',
        remoteId: 'remote-1',
        projectId: 'project-1',
        details: {},
      });
      await entered;
      // The Cancel read the operation just before the step started.
      jest.spyOn(storage, 'getRemoteOperation').mockResolvedValueOnce(started);
      const cancel = expect(runner.cancel(started.id)).rejects.toMatchObject({
        message,
        statusCode: 409,
        details: {
          code: 'REMOTE_OPERATION_CANCEL_FAILED',
          operationId: started.id,
          error: { message: 'clean-up failed', code: null },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await cancel;

      expect(rows.get(started.id)!.state).toBe('failed');
      expect(await statedAndAccepted()).toEqual({ stated: cancellable, accepted: cancellable });
    },
  );
});
