export type VmPowerState = 'running' | 'stopped' | 'unknown';

/** One stop or delete request, saved before it is sent, so that a later run can settle it. */
export interface VmDestroyRequest {
  vmid: number;
  /** Absent for a build that saved no requests: the request can be either one. */
  kind?: 'stop' | 'delete';
  /** When it was sent; without `knownTasks`, the earliest time when it can have been sent. */
  sentAt: string;
  node?: string;
  /** The API token that sent it; Proxmox names it in the task. */
  tokenId?: string;
  /**
   * The stop and delete tasks of the VM that Proxmox listed before the request; null when it could
   * not list them. Absent for a build that saved no requests.
   */
  knownTasks?: string[] | null;
  /** Proxmox accepted the request with this task. */
  taskId?: string;
}

/** Saves the last request durably; null when it ended or Proxmox refused it. */
export type SaveVmDestroyRequest = (request: VmDestroyRequest | null) => Promise<void>;

/** Why the outcome of a request is unknown: no listed task proves it, or a task cannot be read. */
export type VmRequestDoubt = 'no-task' | 'not-read';

export interface VmProvider {
  readonly kind: 'address' | 'proxmox';
  readonly capabilities: Readonly<{ create: boolean; destroy: boolean; powerState: boolean }>;
  /** Calls `save` before and after each request; no request is sent when the first call fails. */
  destroyVm(vmIdentity: string, save: SaveVmDestroyRequest): Promise<void>;
  getPowerState(vmIdentity: string): Promise<VmPowerState>;
  checkPermissions(): Promise<{ ok: boolean; missing: string[] }>;
}
