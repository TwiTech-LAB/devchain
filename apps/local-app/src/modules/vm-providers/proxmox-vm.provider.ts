import {
  ProxmoxClient,
  ProxmoxRemoteError,
  parseSmbiosUuid,
  type ProxmoxQemuEntry,
  type ProxmoxTarget,
  type ProxmoxVmConfig,
} from '@devchain/proxmox-client';
import { ConflictError, NotFoundError } from '../../common/errors/error-types';
import type { VmProviderConnection } from '../storage/models/domain.models';
import type {
  SaveVmDestroyRequest,
  VmDestroyRequest,
  VmPowerState,
  VmProvider,
  VmRequestDoubt,
} from './vm-provider.port';

const TASK_TIMEOUT_MS = 20 * 60_000;
/** The types of the Proxmox tasks that a stop and a delete start; a console is a task too. */
const REQUEST_TASK_TYPES = { stop: 'qmstop', delete: 'qmdestroy' } as const;
/** A full page can hide a task, so it counts as not readable. */
const TASK_LIST_LIMIT = 500;

export const PROXMOX_CAPABILITIES = { create: true, destroy: true, powerState: true } as const;

type VmLocation = ProxmoxQemuEntry & { node: string };

interface VmTask {
  id: string;
  type: string;
  /** Seconds, on the clock of Proxmox. */
  startedAt: number;
  /** The user, or the user and the API token, that started it. */
  owner: string;
  running: boolean;
}

function parseTask(entry: unknown): VmTask & { vmid: string } {
  const { upid, endtime, status } = (entry ?? {}) as Record<string, unknown>;
  const match =
    typeof upid === 'string'
      ? /^UPID:[^:]+:[0-9a-f]+:[0-9a-f]+:([0-9a-f]+):([^:]+):([^:]*):([^:]+):$/i.exec(upid)
      : null;
  if (!match) throw new Error('Invalid Proxmox task entry');
  return {
    id: upid as string,
    startedAt: Number.parseInt(match[1], 16),
    type: match[2],
    vmid: match[3],
    owner: match[4],
    running: !endtime && (!status || String(status).toUpperCase() === 'RUNNING'),
  };
}

export function proxmoxTarget(
  connection: Pick<VmProviderConnection, 'apiUrl' | 'tokenId' | 'sslFingerprint'> & {
    caPem?: string | null;
  },
  tokenSecret: string,
): ProxmoxTarget {
  return {
    origin: connection.apiUrl,
    tokenId: connection.tokenId,
    tokenSecret,
    tlsFingerprint: connection.sslFingerprint,
    caPem: connection.caPem,
  };
}

export function vmTags(config: ProxmoxVmConfig): string[] {
  return String(config.tags ?? '')
    .split(/[;,\s]+/)
    .filter(Boolean);
}

export async function isInPool(
  client: ProxmoxClient,
  target: ProxmoxTarget,
  pool: string,
  vmid: number,
): Promise<boolean> {
  const response = (await client.request(target, {
    method: 'GET',
    path: `/api2/json/pools/${encodeURIComponent(pool)}`,
  })) as { members?: Array<{ vmid?: number; id?: string }> };
  return (
    response?.members?.some(
      (member) => Number(member.vmid) === vmid || member.id === `qemu/${vmid}`,
    ) ?? false
  );
}

export class ProxmoxVmProvider implements VmProvider {
  readonly kind = 'proxmox' as const;
  readonly capabilities = PROXMOX_CAPABILITIES;
  private readonly target: ProxmoxTarget;

  constructor(
    private readonly client: ProxmoxClient,
    private readonly connection: VmProviderConnection,
    tokenSecret: string,
  ) {
    this.target = proxmoxTarget(connection, tokenSecret);
  }

  async destroyVm(vmIdentity: string, save: SaveVmDestroyRequest): Promise<void> {
    await this.destroyLocated(async () => {
      const vm = await this.findVm(vmIdentity);
      if (!vm) throw new NotFoundError('VM', vmIdentity);
      return vm;
    }, save);
  }

  /** With `vmid`, a failed read of that VM keeps its own error, so it never counts as missing. */
  async assertOwnedVmIdentity(vmIdentity: string, vmid?: number): Promise<number> {
    return (await this.getOwnedVm(vmIdentity, vmid)).vmid;
  }

  async getOwnedVm(vmIdentity: string, vmid?: number): Promise<{ vmid: number; name: string }> {
    const vm = await this.findVm(vmIdentity, vmid);
    if (!vm) throw new NotFoundError('VM', vmIdentity);
    const name = await this.assertDestroyGuard(vm);
    return { vmid: vm.vmid, name };
  }

  /** A VMID alone names no VM, so `assertVm` checks before each request that it is still the one. */
  async destroyOwnedVmid(
    vmid: number,
    save: SaveVmDestroyRequest,
    assertVm: () => Promise<void>,
  ): Promise<void> {
    await this.destroyLocated(async () => {
      await assertVm();
      return this.nodeVm(vmid);
    }, save);
  }

  async assertOwnedVmid(vmid: number): Promise<void> {
    await this.assertDestroyGuard(await this.nodeVm(vmid));
  }

  async confirmsVmIdle(vmid: number): Promise<boolean> {
    const vm = await this.nodeVm(vmid);
    const config = await this.client.getVmConfig(this.target, vm.node, vmid);
    if (config.lock) return false;
    // Without node audit, Proxmox hides other tokens' tasks; an empty list is inconclusive.
    if (!(await this.hasNodeAudit(vm.node))) return false;
    const tasks = await this.client.request(this.target, {
      method: 'GET',
      path: `/api2/json/nodes/${encodeURIComponent(vm.node)}/tasks?source=active&vmid=${vmid}&limit=1`,
    });
    return Array.isArray(tasks) && tasks.length === 0;
  }

  private async hasNodeAudit(node: string): Promise<boolean> {
    const permissions = await this.client.request(this.target, {
      method: 'GET',
      path: `/api2/json/access/permissions?path=${encodeURIComponent(`/nodes/${node}`)}`,
    });
    return this.readAclPrivileges(permissions, `/nodes/${node}`)['Sys.Audit'] > 0;
  }

  private async nodeVm(vmid: number): Promise<VmLocation> {
    const vm = (await this.client.getQemuList(this.target, this.connection.node)).find(
      (item) => item.vmid === vmid,
    );
    if (!vm) throw new NotFoundError('VM', String(vmid));
    return { ...vm, node: this.connection.node };
  }

  private async destroyLocated(
    locate: () => Promise<VmLocation>,
    save: SaveVmDestroyRequest,
  ): Promise<void> {
    const guarded = async () => {
      const vm = await locate();
      await this.assertDestroyGuard(vm);
      return vm;
    };
    const vm = await guarded();
    if (vm.status === 'running') await this.sendRequest('stop', vm, guarded, save);
    await this.sendRequest('delete', vm, guarded, save);
  }

  private async sendRequest(
    kind: 'stop' | 'delete',
    { node, vmid }: VmLocation,
    guarded: () => Promise<VmLocation>,
    save: SaveVmDestroyRequest,
  ): Promise<void> {
    const { tokenId } = this.connection;
    const knownTasks = await this.requestTasks({ node, vmid, tokenId }).then(
      (tasks) => tasks.map(({ id }) => id),
      () => null,
    );
    const vm = await guarded();
    const sentAt = new Date().toISOString();
    const request: VmDestroyRequest = { vmid, kind, sentAt, node: vm.node, tokenId, knownTasks };
    await save(request);
    let taskId: string | null;
    try {
      taskId =
        kind === 'stop'
          ? await this.client.stopVm(this.target, vm.node, vm.vmid)
          : await this.client.deleteVm(this.target, vm.node, vm.vmid, {
              purge: true,
              destroyUnreferencedDisks: true,
            });
    } catch (error) {
      if (error instanceof ProxmoxRemoteError && error.details?.refused === true) await save(null);
      throw error;
    }
    if (!taskId) return;
    await save({ ...request, taskId });
    await this.client.waitForTask(this.target, vm.node, taskId, TASK_TIMEOUT_MS);
  }

  /**
   * Waits until the task of an earlier request ended. Null means that it did; otherwise the
   * outcome stays unknown. Proxmox guarantees no time after which a task is visible, so a missing
   * task proves nothing, however old the request is. Never add a time limit here.
   */
  async settleRequest(
    request: VmDestroyRequest,
    save: SaveVmDestroyRequest,
  ): Promise<VmRequestDoubt | null> {
    const node = request.node ?? (await this.nodeOf(request.vmid).catch(() => null));
    if (!node) return 'not-read';
    const located = { ...request, node };
    if (request.taskId) {
      return (await this.taskEnd(located, request.taskId)) ? null : 'not-read';
    }
    const ended = new Set<string>();
    let settled = false;
    for (;;) {
      const tasks = await this.requestTasks(located).catch(() => null);
      if (!tasks) return 'not-read';
      const open = tasks.filter(({ id }) => !ended.has(id));
      const next =
        open.find(({ running }) => running) ?? open.find((task) => this.isTaskOf(request, task));
      if (!next) return settled ? null : 'no-task';
      const own = this.isTaskOf(request, next);
      if (own && request.kind) await save({ ...located, taskId: next.id });
      const end = await this.taskEnd(located, next.id);
      if (!end) return 'not-read';
      ended.add(next.id);
      // A build that saved no requests sent the delete directly after a stop that succeeded.
      if (own && (request.kind || next.type === REQUEST_TASK_TYPES.delete || end === 'failed'))
        settled = true;
    }
  }

  private isTaskOf(request: VmDestroyRequest, task: VmTask): boolean {
    if (task.owner !== (request.tokenId ?? this.connection.tokenId)) return false;
    if (request.kind && task.type !== REQUEST_TASK_TYPES[request.kind]) return false;
    if (request.knownTasks === undefined)
      return task.startedAt >= Math.floor(Date.parse(request.sentAt) / 1000);
    // Without the earlier tasks, every listed one can be older than the request.
    return request.knownTasks !== null && !request.knownTasks.includes(task.id);
  }

  /** Waits for the end of a task; null when it cannot be read or does not end in time. */
  private async taskEnd(
    request: Pick<VmDestroyRequest, 'vmid' | 'tokenId'> & { node: string },
    taskId: string,
  ): Promise<'ended' | 'failed' | null> {
    try {
      await this.client.waitForTask(this.target, request.node, taskId, TASK_TIMEOUT_MS);
      return 'ended';
    } catch (error) {
      if (!(error instanceof ProxmoxRemoteError)) return null;
      if (error.code === 'proxmox_task') return 'failed';
      // The answer of Proxmox for a task whose status it does not have any more.
      if (error.code !== 'proxmox_api' || ![400, 404].includes(Number(error.details?.httpStatus)))
        return null;
      const tasks = await this.requestTasks(request).catch(() => null);
      return tasks && !tasks.some(({ id, running }) => running && id === taskId) ? 'ended' : null;
    }
  }

  /** The running and finished stop and delete tasks of a VMID. Throws when one can be hidden. */
  private async requestTasks({
    node,
    vmid,
    tokenId,
  }: Pick<VmDestroyRequest, 'vmid' | 'tokenId'> & { node: string }): Promise<VmTask[]> {
    // Proxmox shows a token the tasks of another token only with node audit.
    if (tokenId && tokenId !== this.connection.tokenId && !(await this.hasNodeAudit(node)))
      throw new Error('The Proxmox task list can hide tasks of another token');
    const lists = await Promise.all(
      Object.values(REQUEST_TASK_TYPES).map(async (type) => {
        const query = `source=all&vmid=${vmid}&typefilter=${type}&limit=${TASK_LIST_LIMIT}`;
        const entries = await this.client.request(this.target, {
          method: 'GET',
          path: `/api2/json/nodes/${encodeURIComponent(node)}/tasks?${query}`,
        });
        if (!Array.isArray(entries) || entries.length >= TASK_LIST_LIMIT)
          throw new Error('The Proxmox task list is not complete');
        return entries
          .map(parseTask)
          .filter((task) => task.type === type && task.vmid === String(vmid));
      }),
    );
    return lists.flat();
  }

  private async nodeOf(vmid: number): Promise<string> {
    const vms = await this.client.getClusterVmResources(this.target);
    return vms.find((vm) => vm.vmid === vmid)?.node ?? this.connection.node;
  }

  async getPowerState(vmIdentity: string): Promise<VmPowerState> {
    const vm = await this.findVm(vmIdentity);
    if (!vm) return 'unknown';
    const status = (await this.client.request(this.target, {
      method: 'GET',
      path: `/api2/json/nodes/${encodeURIComponent(vm.node)}/qemu/${vm.vmid}/status/current`,
    })) as { status?: unknown };
    return status?.status === 'running' || status?.status === 'stopped' ? status.status : 'unknown';
  }

  async checkPermissions(): Promise<{ ok: boolean; missing: string[] }> {
    const missing: string[] = [];
    let pveMajor: number | null = null;
    try {
      const version = await this.client.getVersion(this.target);
      const match = typeof version.version === 'string' ? /^(\d+)/.exec(version.version) : null;
      pveMajor = match ? Number(match[1]) : null;
    } catch {
      missing.push('API access');
    }
    const missingGuestAgentRight =
      pveMajor === null
        ? 'VM.Monitor or VM.GuestAgent.Audit'
        : pveMajor >= 9
          ? 'VM.GuestAgent.Audit'
          : 'VM.Monitor';
    // PVE 9 split VM.Monitor into VM.GuestAgent.* rights; Unrestricted also covers file reads.
    const fileReadRights =
      pveMajor === null
        ? ['VM.GuestAgent.FileRead', 'VM.GuestAgent.Unrestricted', 'VM.Monitor']
        : pveMajor >= 9
          ? ['VM.GuestAgent.FileRead', 'VM.GuestAgent.Unrestricted']
          : ['VM.Monitor'];
    // Unrestricted is the exec-level right, so the message never asks for it.
    const missingFileReadRight = fileReadRights
      .filter((right) => right !== 'VM.GuestAgent.Unrestricted')
      .join(' or ');
    const probe = async (label: string, call: () => Promise<unknown>): Promise<void> => {
      try {
        await call();
      } catch {
        missing.push(label);
      }
    };
    await probe(`Datastore.Audit on /storage/${this.connection.imageStorage}`, () =>
      this.client.listStorageContent(
        this.target,
        this.connection.node,
        this.connection.imageStorage,
        'import',
      ),
    );
    let nextId: number | null = null;
    try {
      const candidate = await this.client.getNextId(this.target);
      if (candidate < 100 || candidate > 999_999_999) throw new Error('Invalid Proxmox VMID');
      nextId = candidate;
    } catch {
      missing.push('VM.Allocate (nextid)');
    }

    const required: Array<[string, string[]]> = [
      [
        `/pool/${this.connection.pool}`,
        [
          'Pool.Audit',
          'VM.Allocate',
          'VM.Audit',
          'VM.Clone',
          'VM.Config.CPU',
          'VM.Config.Memory',
          'VM.Config.Disk',
          'VM.Config.Network',
          'VM.PowerMgmt',
        ],
      ],
      [`/storage/${this.connection.storage}`, ['Datastore.Audit', 'Datastore.AllocateSpace']],
      [
        `/storage/${this.connection.imageStorage}`,
        ['Datastore.Audit', 'Datastore.AllocateSpace', 'Datastore.AllocateTemplate'],
      ],
      [`/sdn/zones/localnetwork/${this.connection.bridge}`, ['SDN.Use']],
      [`/nodes/${this.connection.node}`, ['Sys.AccessNetwork']],
    ];
    for (const [path, privileges] of required) {
      try {
        const response: unknown = await this.client.request(this.target, {
          method: 'GET',
          path: `/api2/json/access/permissions?path=${encodeURIComponent(path)}`,
        });
        const granted = this.readAclPrivileges(response, path);
        for (const privilege of privileges) {
          if (!(privilege in granted)) missing.push(`${privilege} on ${path}`);
        }
        if (
          path === `/pool/${this.connection.pool}` &&
          !('VM.Monitor' in granted) &&
          !('VM.GuestAgent.Audit' in granted)
        ) {
          missing.push(`${missingGuestAgentRight} on ${path}`);
        }
        if (
          path === `/pool/${this.connection.pool}` &&
          !fileReadRights.some((right) => right in granted)
        ) {
          missing.push(`${missingFileReadRight} on ${path}`);
        }
      } catch {
        for (const privilege of privileges) missing.push(`${privilege} on ${path}`);
        if (path === `/pool/${this.connection.pool}`) {
          missing.push(`${missingGuestAgentRight} on ${path}`);
          missing.push(`${missingFileReadRight} on ${path}`);
        }
      }
    }

    // Proxmox validates VMIDs before create permissions: an invalid-ID POST proves
    // nothing, while a valid-ID POST could create a VM with an overprivileged token.
    if (nextId === null) {
      missing.push('VM.Allocate outside pool (could not verify)');
    } else {
      try {
        const path = `/vms/${nextId}`;
        const permissions: unknown = await this.client.getOwnVmAclPermissions(this.target, nextId);
        if ('VM.Allocate' in this.readAclPrivileges(permissions, path)) {
          missing.push('VM.Allocate outside pool');
        }
      } catch {
        missing.push('VM.Allocate outside pool (could not verify)');
      }
    }
    return { ok: missing.length === 0, missing: [...new Set(missing)] };
  }

  private readAclPrivileges(response: unknown, path: string): Record<string, number> {
    if (typeof response !== 'object' || response === null || Array.isArray(response)) {
      throw new Error('Invalid permissions response');
    }
    const paths = response as Record<string, unknown>;
    if (Object.keys(paths).length === 0) return {};
    if (!Object.prototype.hasOwnProperty.call(paths, path)) {
      throw new Error('Missing ACL path in permissions response');
    }
    const privileges = paths[path];
    if (typeof privileges !== 'object' || privileges === null || Array.isArray(privileges)) {
      throw new Error('Invalid ACL privileges');
    }
    for (const value of Object.values(privileges)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('Invalid ACL privilege value');
      }
    }
    return privileges as Record<string, number>;
  }

  private async findVm(vmIdentity: string, vmid?: number): Promise<VmLocation | null> {
    const resources = await this.client.getClusterVmResources(this.target);
    for (const resource of resources) {
      if (!resource.node || resource.template) continue;
      try {
        const config = await this.client.getVmConfig(this.target, resource.node, resource.vmid);
        if (parseSmbiosUuid(config) === vmIdentity.toLowerCase()) {
          return { ...resource, node: resource.node };
        }
      } catch (error) {
        if (resource.vmid === vmid) throw error;
        // Permission-filtered inventory may include a VM whose config is unreadable.
      }
    }
    return null;
  }

  private async assertDestroyGuard(vm: VmLocation): Promise<string> {
    const config = await this.client.getVmConfig(this.target, vm.node, vm.vmid);
    const inPool = await isInPool(this.client, this.target, this.connection.pool, vm.vmid);
    const name = typeof config.name === 'string' ? config.name : '';
    const failures = [
      ...(!inPool ? ['pool'] : []),
      ...(!vmTags(config).includes(this.connection.tag) ? ['tag'] : []),
      ...(!name.startsWith(this.connection.namePrefix) ? ['name prefix'] : []),
      ...(vm.vmid < this.connection.vmidMin || vm.vmid > this.connection.vmidMax
        ? ['VMID range']
        : []),
    ];
    if (failures.length > 0)
      throw new ConflictError(`VM destroy guard refused: ${failures.join(', ')}.`);
    return name;
  }
}
