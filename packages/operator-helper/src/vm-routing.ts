import {
  isOperatorCallTool,
  readOperatorCallTarget,
  type OperatorVmDirectory,
} from '@devchain/shared';

type Vm = OperatorVmDirectory['vms'][number];

type VmRoute =
  | { kind: 'vm'; vm: Vm; candidateCount: number }
  | { kind: 'target-required'; peers: Pick<Vm, 'remoteId' | 'name'>[] }
  | { kind: 'unavailable' };

export function selectVm(
  body: unknown,
  eligible: readonly string[],
  directory: OperatorVmDirectory | null,
  tried?: ReadonlySet<string>,
): VmRoute {
  const eligibleIds = new Set(eligible);
  const available = directory?.vms.filter(({ remoteId }) => eligibleIds.has(remoteId)) ?? [];
  const untried = available.filter(({ remoteId }) => !tried?.has(remoteId));
  const { remoteId, resultOwner, toolName, malformedTarget } = readOperatorCallTarget(body);
  const target = remoteId ?? resultOwner;
  const vm =
    target === undefined ? untried[0] : available.find(({ remoteId }) => remoteId === target);
  if (
    malformedTarget ||
    (remoteId !== undefined && resultOwner !== undefined && remoteId !== resultOwner) ||
    (target === undefined ? eligibleIds.size > 1 && isOperatorCallTool(toolName) : !vm)
  ) {
    return {
      kind: 'target-required',
      peers: available.map(({ remoteId, name }) => ({ remoteId, name })),
    };
  }
  // An explicit target comes from all available VMs, so it can name one that was already tried.
  return vm && !tried?.has(vm.remoteId)
    ? { kind: 'vm', vm, candidateCount: untried.length }
    : { kind: 'unavailable' };
}
