import {
  OPERATOR_CONTROL_SCOPE,
  type OperatorPermissionPolicy,
  type OperatorProgressPolicy,
  type OperatorScopedContext,
  type TunnelOperatorLinkSetFrame,
} from '@devchain/shared';
import { isDeepStrictEqual } from 'node:util';
import { isIpAllowed, parseIp } from '../../operator-mcp/operator-mcp-allowlist';
import type {
  OperatorHeldAccess,
  OperatorHeldReach,
} from '../../operator-mcp/operator-workspace-resources';
import type { Remote } from '../../storage/models/domain.models';

/** The part of an update that gives rights to apps, to the public link and to helpers. */
export interface AccessSettings {
  announce: Omit<TunnelOperatorLinkSetFrame, 'type' | 'v' | 'ctrl' | 'id'>;
  // The bridge gets these four inside the version or not at all.
  allowlist: string[];
  codeReading: boolean;
  confirmDestructive: boolean;
  /** Also without a connection, when `announce` has no progress policy. */
  assignments: OperatorProgressPolicy['assignments'];
  /** Every VM of Home. The bridge does not know a VM without a relay login. */
  vms: readonly Pick<Remote, 'id' | 'tlsFingerprint'>[];
}

/** Another certificate is another computer, because Home connects only to the known one. */
export const vmKey = ({ id, tlsFingerprint }: AccessSettings['vms'][number]) =>
  id + ' ' + tlsFingerprint;

/** Rights that no call is checked for here. A VM holds them too, for an offline Home. */
function vmRights({ assignments, allowlist, confirmDestructive }: AccessSettings): string[] {
  return [
    // An empty list allows every address, so its first entry takes access away.
    ...(allowlist.length ? allowlist : ['any']),
    ...(confirmDestructive ? [] : ['unconfirmed']),
    ...assignments.flatMap(({ projectIds, ...vm }) =>
      [null, ...projectIds].map((id) => JSON.stringify([vm, id])),
    ),
  ];
}

function retain(known: Set<string>, live: string[]): void {
  const now = new Set(live);
  for (const id of known) if (!now.has(id)) known.delete(id);
}

/**
 * What a call over the bridge may do while a newer change waits for its proof: the settings
 * that the bridge accepted, without everything that this PC took away since it announced them.
 * A right that was away for a moment does not come back without a new proof.
 */
export class ConfirmedAccess {
  readonly policy?: OperatorPermissionPolicy;
  /** The settings that the bridge accepted after these. A call that still runs must pass both. */
  next?: ConfirmedAccess;
  private open = true;
  private link: boolean;
  private apps: boolean;
  private control: boolean;
  private codeReading: boolean;
  /** The bridge ended the apps or gave no receipt for them. This PC did not take them away. */
  private stopped = false;
  private readonly allowlists: string[][] = [];
  private readonly helpers: Set<string>;
  private readonly workspaces: Set<string>;
  private readonly vms: Set<string>;
  private readonly vmRights: Set<string>;
  private readonly whole: string;
  /** Every workspace of a project since then. An app must have all of them. */
  private readonly projects: Map<string, Set<string>>;

  constructor(private readonly announced: AccessSettings) {
    const { announce, codeReading, vms } = announced;
    const { permissionPolicy: policy } = announce;
    this.policy = policy;
    this.link = announce.linkHash !== null;
    this.apps = !!policy;
    this.control = !!policy?.controlEnabled;
    this.codeReading = codeReading;
    this.helpers = new Set(announce.helperKids);
    this.workspaces = new Set(policy?.workspaces.map(({ workspaceId }) => workspaceId));
    this.vms = new Set(vms.map(vmKey));
    this.vmRights = new Set(vmRights(announced));
    this.projects = new Map(
      policy?.projects.map(({ projectId, workspaceId }) => [projectId, new Set([workspaceId])]),
    );
    this.narrow(announced);
    this.whole = this.size();
  }

  get version(): string | undefined {
    return this.announced.announce.version;
  }

  /** The version and the rights outside of it. */
  get key(): string {
    const { assignments, vms } = this.announced;
    return JSON.stringify([this.version, assignments, vms.map(vmKey)]);
  }

  /** On each change of this PC, before it is sent. */
  narrow(settings: AccessSettings): void {
    const { announce, allowlist, codeReading, vms } = settings;
    retain(this.vmRights, vmRights(settings));
    const { linkHash, tokenSha256 } = this.announced.announce;
    this.open &&= announce.publicEnabled;
    this.link &&= announce.linkHash === linkHash && announce.tokenSha256 === tokenSha256;
    this.codeReading &&= codeReading;
    retain(this.vms, vms.map(vmKey));
    retain(this.helpers, announce.helperKids ?? []);
    if (!this.allowlists.some((known) => isDeepStrictEqual(known, allowlist)))
      this.allowlists.push(allowlist);
    const { permissionPolicy: live } = announce;
    this.apps &&= !!live;
    if (!live) return;
    this.control &&= live.controlEnabled;
    retain(
      this.workspaces,
      live.workspaces.map(({ workspaceId }) => workspaceId),
    );
    const owners = new Map(live.projects.map((p) => [p.projectId, p.workspaceId]));
    for (const [id, workspaces] of this.projects) {
      const owner = owners.get(id);
      if (owner === undefined) this.projects.delete(id);
      else workspaces.add(owner);
    }
  }

  /**
   * Another value after each right that was taken away, and never the first one again. A kind of
   * right that is not counted here gets no own update after it was away for a moment.
   */
  private sizes(): { all: string; apps: string } {
    const { open, link, codeReading, control, helpers, vms, vmRights, workspaces } = this;
    const sizes = (...sets: Set<string>[]) => sets.map(({ size }) => size);
    return {
      all: [open, link, codeReading, ...sizes(helpers, vms, vmRights)].join(),
      apps: [this.apps, control, ...sizes(workspaces, ...this.projects.values())].join(),
    };
  }

  /** For the push to a VM: the same with the end of the apps. */
  private size(): string {
    const { all, apps } = this.sizes();
    return [all, this.apps && this.stopped, apps].join();
  }

  /**
   * Who has a right in these settings that was away for a moment: a direct change to them would
   * have left more. `apps`: only apps have such a right. Another entry for the same addresses
   * also counts. That only costs one more update, because `allowsAddress` decides by itself.
   */
  wasAway(settings: AccessSettings): 'all' | 'apps' | undefined {
    const direct = new ConfirmedAccess(this.announced);
    direct.narrow(settings);
    const [most, left] = [direct.sizes(), this.sizes()];
    if (most.all !== left.all) return 'all';
    if (most.apps !== left.apps) return 'apps';
  }

  /** One of its rights is away or was away, apart from the rights of apps. */
  get isReduced(): boolean {
    return new ConfirmedAccess(this.announced).sizes().all !== this.sizes().all;
  }

  /** The accepted progress, if nothing was taken away since then, also not for a moment. */
  get unreducedProgress(): TunnelOperatorLinkSetFrame['progressPolicy'] {
    return this.size() === this.whole ? this.announced.announce.progressPolicy : undefined;
  }

  /** False if code reading was off at any time since then. */
  get readsCode(): boolean {
    return this.codeReading && (!this.next || this.next.readsCode);
  }

  stopApps(): void {
    this.stopped = true;
  }

  allowsAddress(clientIp: string | null): boolean {
    const ip = parseIp(clientIp);
    return this.open && this.allowlists.every((list) => isIpAllowed(ip, list));
  }

  /** For a caller with the newest link and token. */
  allowsLink(clientIp: string | null): boolean {
    return this.link && this.allowsAddress(clientIp);
  }

  allowsHelper(kid: string): boolean {
    return this.open && this.helpers.has(kid);
  }

  allowsApp(context: OperatorScopedContext, clientIp: string): boolean {
    const { effective } = context.policy;
    return (
      this.apps &&
      !this.stopped &&
      (this.control || context.permission !== OPERATOR_CONTROL_SCOPE) &&
      this.allowsAddress(clientIp) &&
      (effective.kind === 'entire' ||
        effective.workspaceIds.every((id) => this.workspaces.has(id))) &&
      (!this.next || this.next.allowsApp(context, clientIp))
    );
  }

  /** What waits for every caller. Before the first accepted update of a socket, all of it. */
  static heldFromAll(
    { vms, codeReading }: AccessSettings,
    accepted?: ConfirmedAccess,
  ): OperatorHeldAccess {
    const waiting = vms.filter((vm) => !accepted?.vms.has(vmKey(vm)));
    return {
      remoteIds: new Set(waiting.map(({ id }) => id)),
      code: codeReading && !accepted?.codeReading,
    };
  }

  /**
   * What the newest settings give to apps and these did not give, or not in this place.
   * `before`: the same from the start of a call, because nothing new may open while it runs.
   * `isOwn`: a project that a write of this call can have made itself.
   */
  held(
    settings: AccessSettings,
    before?: OperatorHeldReach,
    isOwn = (_projectId: string) => false,
  ): OperatorHeldReach | undefined {
    const live = settings.announce.permissionPolicy;
    if (!live) return before;
    const projects = new Map(before?.projects);
    for (const { projectId } of live.projects) {
      const workspaces = this.projects.get(projectId);
      if (workspaces?.size === 1 || isOwn(projectId)) continue;
      const older = projects.get(projectId);
      const isNew = !workspaces || older?.length === 0;
      projects.set(projectId, isNew ? [] : [...new Set([...(older ?? []), ...workspaces])]);
    }
    const all = ConfirmedAccess.heldFromAll(settings, this);
    const remoteIds = new Set([...(before?.remoteIds ?? []), ...all.remoteIds]);
    const code = !!before?.code || all.code;
    if (projects.size || remoteIds.size || code) return { projects, remoteIds, code };
  }
}
