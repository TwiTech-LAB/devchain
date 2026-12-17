import {
  matchesProgressRead,
  operatorProgressIpAllowed,
  ProgressAnswerSchema,
  TUNNEL_PROGRESS_ANSWER,
  type ProgressAnswer,
  type ProgressRead,
  type ProgressReadResult,
} from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { PendingAskUserQuestionService } from '../../hooks/services/pending-ask-user-question.service';
import { OperatorMcpAccessService } from '../../operator-mcp/operator-mcp-access.service';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import { HostOperatorPublicSettingsService } from '../../remotes/host/host-operator-public-settings.service';
import { ActiveSessionLookup } from '../../sessions/services/active-session-lookup.service';
import {
  STORAGE_SERVICE,
  type ProjectStorage,
  type RemoteStorage,
} from '../../storage/interfaces/storage.interface';

type Admission =
  | { op: 'admitted'; projectIds?: string[] }
  | Extract<ProgressReadResult, { op: 'error' }>;

@Injectable()
export class TunnelProgressReadService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<ProjectStorage, 'listProgressProjects'> &
      Pick<RemoteStorage, 'listOperatorProgressBindings'>,
    private readonly sessions: ActiveSessionLookup,
    private readonly questions: PendingAskUserQuestionService,
    private readonly access: OperatorMcpAccessService,
    private readonly tunnel: OperatorMcpTunnelStatus,
    private readonly host: HostOperatorPublicSettingsService,
  ) {}

  async handle(read: ProgressRead, current: () => boolean): Promise<ProgressAnswer> {
    const answer = (result: ProgressReadResult): ProgressAnswer => ({
      type: TUNNEL_PROGRESS_ANSWER,
      v: read.v,
      id: read.id,
      result,
    });
    try {
      const admission = this.admit(read, current);
      if (admission.op === 'error') return answer(admission);
      const result = await this.query(read, admission.projectIds);
      const latest = this.admit(read, current);
      if (latest.op === 'error') return answer(latest);
      const parsed = ProgressAnswerSchema.safeParse(answer(result));
      if (parsed.success && matchesProgressRead(read, parsed.data)) return parsed.data;
    } catch {
      // Storage and policy failures must not leak project details or become live zeros.
    }
    return answer({ op: 'error', code: 'unavailable' });
  }

  private admit(read: ProgressRead, current: () => boolean): Admission {
    if (read.expiresAt <= Date.now()) return { op: 'error', code: 'expired' };
    if (!current()) return { op: 'error', code: 'stale' };
    if (read.op === 'home-page') {
      const policy = this.tunnel.getAcceptedProgress()?.policy;
      if (
        !policy ||
        policy.homeInstanceId !== read.homeInstanceId ||
        policy.revision !== read.revision ||
        policy.baseVersion !== read.baseVersion
      )
        return { op: 'error', code: 'stale' };
      if (
        this.access.checkProgress(read.clientIp) !== 'admitted' ||
        !operatorProgressIpAllowed(read.clientIp, policy.allowlist)
      )
        return { op: 'error', code: 'forbidden' };
      return { op: 'admitted' };
    }
    if (!this.access.isClaimed()) return { op: 'error', code: 'forbidden' };
    const checked = this.host.checkProgress(read.clientIp, read.revision, read.digest);
    if (checked.kind !== 'admitted')
      return { op: 'error', code: checked.kind === 'forbidden' ? 'forbidden' : 'stale' };
    const proof = checked.progress;
    if (
      proof.instanceId !== read.instanceId ||
      proof.remoteId !== read.remoteId ||
      proof.homeInstanceId !== read.homeInstanceId ||
      proof.baseVersion !== read.baseVersion
    )
      return { op: 'error', code: 'stale' };
    if (read.op === 'vm-counts') {
      const assigned = new Set(proof.projectIds);
      if (!read.projectIds.every((id) => assigned.has(id)))
        return { op: 'error', code: 'forbidden' };
      return { op: 'admitted', projectIds: read.projectIds };
    }
    return { op: 'admitted', projectIds: proof.projectIds };
  }

  private async query(read: ProgressRead, projectIds?: string[]): Promise<ProgressReadResult> {
    if (read.op === 'vm-total') {
      const { total, roster } = await this.storage.listProgressProjects({
        projectIds,
        countOnly: true,
      });
      return { op: read.op, total, roster };
    }
    const page =
      read.op === 'vm-counts'
        ? { limit: read.projectIds.length, offset: 0 }
        : { limit: read.limit, offset: read.offset };
    const { items, total, roster } = await this.storage.listProgressProjects({
      ...page,
      projectIds,
    });
    const owners = new Map<string, string>();
    if (read.op === 'home-page') {
      for (const binding of this.storage.listOperatorProgressBindings())
        owners.set(binding.projectId, binding.remoteId);
    }
    const local = items.map((row) => row.id).filter((id) => !owners.has(id));
    const active = new Map<string, { projectId: string; sessionId: string }>();
    for (const row of this.sessions.listRunningMainSessions(local)) active.set(row.agentId, row);
    const counts = new Map(local.map((id) => [id, 0]));
    for (const { projectId, sessionId } of active.values()) {
      if (this.questions.hasPendingQuestion(sessionId))
        counts.set(projectId, counts.get(projectId)! + 1);
    }
    const asOf = new Date().toISOString();
    if (read.op === 'vm-counts')
      return {
        op: read.op,
        asOf,
        items: items.map(({ id }) => ({ projectId: id, waitingQuestions: counts.get(id)! })),
      };
    if (read.op === 'vm-page')
      return {
        op: read.op,
        asOf,
        total,
        roster,
        items: items.map(({ id, name }) => ({
          projectId: id,
          name,
          waitingQuestions: counts.get(id)!,
        })),
      };
    return {
      op: read.op,
      asOf,
      total,
      roster,
      items: items.map(({ id, name }) => {
        const remoteId = owners.get(id);
        return remoteId === undefined
          ? { projectId: id, name, remoteId: null, waitingQuestions: counts.get(id)! }
          : { projectId: id, name, remoteId, waitingQuestions: null };
      }),
    };
  }
}
