import { NotFoundError } from '../../../common/errors/error-types';
import type { RemoteStorage } from '../../storage/interfaces/storage.interface';
import type { RemoteOperation, RemoteOperationStepError } from '../../storage/models/domain.models';
import type {
  SaveVmDestroyRequest,
  VmDestroyRequest,
  VmRequestDoubt,
} from '../../vm-providers/vm-provider.port';
import type { VmProvidersService } from '../../vm-providers/vm-providers.service';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';

export const VM_DELETE_OUTCOME_UNKNOWN = 'VM_DELETE_OUTCOME_UNKNOWN';

export interface VmDestroyRecordDetails {
  /**
   * The last stop or delete request whose end DevChain has not seen. Null when there is none.
   * Absent before an attempt, and after an attempt of a build that saved no requests.
   */
  destroyRequest?: VmDestroyRequest | null;
}

interface DestroyTarget {
  storage: RemoteStorage;
  providers: VmProvidersService;
  operation: RemoteOperation;
  /** The details that the runner saves when the step ends. */
  details: Record<string, unknown> & VmDestroyRecordDetails;
  connectionId: string;
}

interface AttemptTarget extends DestroyTarget {
  attemptKey: string;
  currentVmid: () => Promise<number>;
}

/** Whether the provider no longer has the VM, so an earlier delete finished. */
export async function confirmedVmGone(
  providers: VmProvidersService,
  connectionId: string,
  vmIdentity: string,
  vmid?: unknown,
): Promise<boolean> {
  try {
    await (
      await providers.forConnection(connectionId)
    ).assertOwnedVmIdentity(vmIdentity, typeof vmid === 'number' ? vmid : undefined);
  } catch (error) {
    return error instanceof NotFoundError;
  }
  return false;
}

/** Whether the provider proves that no task runs on the VM; false without a known vmid. */
export async function confirmedVmIdle(
  providers: VmProvidersService,
  connectionId: string,
  vmid: unknown,
): Promise<boolean> {
  return (
    typeof vmid === 'number' && (await providers.forConnection(connectionId)).confirmsVmIdle(vmid)
  );
}

const SENT = String.raw`(?:POST \S+/status/stop|DELETE )`;
/** A 500 is no proof: the saved error does not hold the message of Proxmox. */
const REFUSED = new RegExp(
  `^Proxmox returned 4\\d\\d for ${SENT}` +
    `|^Proxmox (?:host could not be reached|TLS verification failed) for ${SENT}.*\\((?!EPROTO)\\w+\\)$`,
);

/** Reads what a build that saved no requests left: the error of its last run. */
function requestOfOlderBuild(
  vmid: number,
  createdAt: string,
  startedAt: string | null | undefined,
  error: RemoteOperationStepError | null | undefined,
): VmDestroyRequest | null {
  const message = error?.message ?? '';
  if (message === 'Proxmox task failed' || REFUSED.test(message)) return null;
  const task = / for GET \S*\/nodes\/([^/\s]+)\/tasks\/([^/\s]+)\/status/.exec(message);
  if (task) {
    const [node, taskId] = [decodeURIComponent(task[1]), decodeURIComponent(task[2])];
    return { vmid, sentAt: startedAt ?? createdAt, node, taskId };
  }
  const sent = new RegExp(` for ${SENT}`).exec(message)?.[0];
  // Only errors of DevChain have a code. They and a failed read come before the first request.
  const sentNothing = Boolean(error?.code) || message.includes(' for GET ');
  return {
    vmid,
    ...(sent && { kind: sent.includes('POST') ? ('stop' as const) : ('delete' as const) }),
    sentAt: sentNothing ? createdAt : (startedAt ?? createdAt),
  };
}

/** The last request that a saved operation knows of; undefined when it attempted none. */
function savedRequest(operation: RemoteOperation): VmDestroyRequest | null | undefined {
  const details = operation.details as VmDestroyRecordDetails & {
    vmid?: number;
    oldVmid?: number;
    destroyAttempted?: boolean;
    oldDestroyAttempted?: boolean;
    cancelError?: RemoteOperationStepError;
  };
  const { createdAt } = operation;
  if (operation.kind === 'create_vm') {
    if (details.destroyRequest !== undefined) return details.destroyRequest;
    // The Cancel of a Create saved no attempt, only its error. A failed read sent nothing.
    const error = details.cancelError;
    const sent = /^Proxmox (?!.* for GET (?!\S*\/tasks\/))/.test(error?.message ?? '');
    return sent && details.vmid
      ? requestOfOlderBuild(details.vmid, createdAt, null, error)
      : undefined;
  }
  const [attempted, vmid] =
    operation.kind === 'reset_vm'
      ? [details.oldDestroyAttempted, details.oldVmid]
      : [details.destroyAttempted, details.vmid];
  if (attempted !== true || !vmid) return undefined;
  const step = operation.steps.find(({ id }) => id === 'destroy');
  if (step?.state === 'done') return null;
  if (details.destroyRequest !== undefined) return details.destroyRequest;
  return requestOfOlderBuild(vmid, createdAt, step?.startedAt, step?.error);
}

/**
 * For an attempt of a build that saved no requests: its last request as a record. Both a Retry and
 * the next start of the step clear the error and the start time that it is read from.
 */
export function olderAttemptDetails(
  operation: RemoteOperation,
): VmDestroyRecordDetails | undefined {
  if ((operation.details as VmDestroyRecordDetails).destroyRequest !== undefined) return undefined;
  const destroyRequest = savedRequest(operation);
  return destroyRequest === undefined ? undefined : { destroyRequest };
}

function saveRequest({ storage, operation, details }: DestroyTarget): SaveVmDestroyRequest {
  return async (request) => {
    // A request that could not be saved is not sent, so it must not stay in `details` either.
    const unsent = request !== null && !request.taskId;
    if (!unsent) details.destroyRequest = request;
    await storage.updateRemoteOperation(operation.id, {
      details: { ...details, destroyRequest: request },
    });
    details.destroyRequest = request;
  };
}

function outcomeUnknown(
  request: VmDestroyRequest,
  doubt: VmRequestDoubt,
  action: 'Retry' | 'Cancel',
): RemoteOperationStepRefusedError {
  const reason =
    doubt === 'no-task'
      ? 'Proxmox shows no task that proves how it ended.'
      : 'DevChain could not read its task, or the task did not end in time.';
  return new RemoteOperationStepRefusedError(
    VM_DELETE_OUTCOME_UNKNOWN,
    `DevChain does not know what happened to its last ${request.kind ?? 'stop or delete'} request for this VM. ${reason} DevChain did not send a request again. ` +
      `Look at the task history of this VM in Proxmox. ${action} checks the outcome again and sends nothing while it is unknown. ` +
      `If you delete the VM in Proxmox, ${action} finishes this operation.`,
  );
}

/** Throws while the outcome of the saved request is unknown. Force does not change this. */
async function settleSavedRequest(
  target: DestroyTarget,
  action: 'Retry' | 'Cancel',
): Promise<void> {
  const request = target.details.destroyRequest;
  if (!request) return;
  const provider = await target.providers.forConnection(target.connectionId);
  const save = saveRequest(target);
  const doubt = await provider.settleRequest(request, save);
  if (doubt) throw outcomeUnknown(request, doubt, action);
  await save(null);
}

/** The open request of an earlier operation on this VM: a Destroy can take over a failed Reset. */
async function takeOverRequest(target: AttemptTarget): Promise<void> {
  const { storage, operation, details, attemptKey } = target;
  const earlier = await storage.listRemoteOperations({
    remoteId: operation.remoteId,
    kinds: ['create_vm', 'reset_vm', 'destroy_vm'],
  });
  for (const other of earlier) {
    const request = other.id === operation.id ? undefined : savedRequest(other);
    // A Create can have moved on to another VMID.
    if (request === undefined || (request && request.vmid !== (await target.currentVmid())))
      continue;
    if (request) {
      details.destroyRequest = request;
      details[attemptKey] = true;
    }
    return;
  }
}

/**
 * The one gate before a stop or delete request: it returns only when no earlier request for the VM
 * is open, and says whether there was an attempt, so that a missing VM now means a finished delete.
 */
export async function settleEarlierRequest(target: AttemptTarget): Promise<boolean> {
  const { operation, details, attemptKey } = target;
  if (details[attemptKey] !== true) await takeOverRequest(target);
  else if (details.destroyRequest === undefined)
    details.destroyRequest = savedRequest({ ...operation, details });
  await settleSavedRequest(target, 'Retry');
  return details[attemptKey] === true;
}

/** The record of the Cancel of a Create, whose stop and delete go through the same gate. */
export function cleanupRequests(target: DestroyTarget): {
  settle: () => Promise<void>;
  save: SaveVmDestroyRequest;
} {
  // From here on, a record always exists, so a later failure is never read as an older build's.
  const request = savedRequest(target.operation);
  target.details.destroyRequest = request && request.vmid === target.details.vmid ? request : null;
  return { settle: () => settleSavedRequest(target, 'Cancel'), save: saveRequest(target) };
}

/** Settles the earlier request, saves the first attempt with an empty record, and deletes. */
async function attemptDestroy(
  target: AttemptTarget,
  beforeRequest: () => Promise<void>,
  destroy: (save: SaveVmDestroyRequest) => Promise<void>,
  confirmedGone: () => Promise<boolean>,
): Promise<void> {
  const { storage, operation, details, attemptKey } = target;
  const previouslyAttempted = await settleEarlierRequest(target);
  await beforeRequest();
  if (!previouslyAttempted) {
    details[attemptKey] = true;
    details.destroyRequest = null;
    await storage.updateRemoteOperation(operation.id, { details: { ...details } });
  }
  try {
    await destroy(saveRequest(target));
  } catch (error) {
    if (!previouslyAttempted || !(error instanceof NotFoundError) || !(await confirmedGone()))
      throw error;
  }
  details.destroyRequest = null;
}

/**
 * A missing VM is success only after a guarded delete was attempted on an earlier run.
 * `beforeRequest` can still stop each delete request; it does not run for a VM that is gone.
 */
export async function destroyGuardedVm(
  input: AttemptTarget & {
    vmIdentity: string;
    vmidKey: string;
    vmGone?: boolean;
    beforeRequest: () => Promise<void>;
  },
): Promise<void> {
  if (input.vmGone) return;
  const { storage, providers, operation, details, connectionId, vmIdentity, vmidKey } = input;
  const provider = await providers.forConnection(connectionId);
  if (typeof details[vmidKey] !== 'number') {
    details[vmidKey] = await input.currentVmid();
    await storage.updateRemoteOperation(operation.id, { details: { ...details } });
  }
  await attemptDestroy(
    input,
    input.beforeRequest,
    (save) => provider.destroyVm(vmIdentity, save),
    () => confirmedVmGone(providers, connectionId, vmIdentity, details[vmidKey]),
  );
}

/** `assertVm` throws when the VMID no longer holds the VM to delete. */
export async function destroyGuardedVmid(
  input: AttemptTarget & { vmid: number; assertVm: () => Promise<void> },
): Promise<void> {
  const provider = await input.providers.forConnection(input.connectionId);
  await attemptDestroy(
    input,
    async () => undefined,
    (save) => provider.destroyOwnedVmid(input.vmid, save, input.assertVm),
    async () => true,
  );
}
