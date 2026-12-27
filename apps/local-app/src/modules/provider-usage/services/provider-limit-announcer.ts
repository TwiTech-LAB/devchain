import { ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { MAX_OTHER_TRACKS } from '../../project-changes/project-change-entry';
import { ProjectChangeJournal } from '../../project-changes/project-change-journal';
import { STORAGE_SERVICE, type StorageService } from '../../storage/interfaces/storage.interface';
import type { ProviderUsageAccount } from '../provider-usage.types';
import {
  accountRef,
  describeWindow,
  isForgotten,
  type ProviderLimitLevel,
  type ProviderLimitState,
  type ProviderLimitStates,
} from './provider-limit-state';
import { ProviderUsageAccountsService } from './provider-usage-accounts.service';

const logger = createLogger('ProviderLimitAnnouncer');

/** One project with one track, or with Main (null). */
interface Scope {
  projectId: string;
  trackId: string | null;
  /** The journal generation that holds the entries behind `told`. */
  generation: string | null;
  /** The level of the last recorded entry of each window. No level: none, or a recovery. */
  told: Map<string, ProviderLimitLevel>;
}

interface InterestedAccount {
  provider: ProviderUsageAccount['provider'];
  scopes: Map<string, Scope>;
}

interface Difference {
  scope: Scope;
  windowId: string;
  state: ProviderLimitState;
}

interface ScopeUsers {
  /** Number of enabled agents that use the account, by track. */
  agents: ReadonlyMap<string | null, number>;
  /** Tracks with an agent whose account is not known at the moment. */
  unresolved: ReadonlySet<string | null>;
}

/**
 * Tells the change feed of each interested project when a limit state gets a new level.
 * A scope stays interested after its sessions ended, so that it hears of the recovery.
 */
@Injectable()
export class ProviderLimitAnnouncer {
  private readonly interested = new Map<string, InterestedAccount>();

  constructor(
    private readonly accounts: ProviderUsageAccountsService,
    private readonly journal: ProjectChangeJournal,
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      StorageService,
      'getRemoteProjectBinding' | 'isProjectAbandoned'
    >,
  ) {}

  addScope(
    { key, provider }: ProviderUsageAccount,
    { projectId, trackId }: Pick<Scope, 'projectId' | 'trackId'>,
  ): void {
    let account = this.interested.get(key);
    if (!account) this.interested.set(key, (account = { provider, scopes: new Map() }));
    const scopeKey = `${projectId}\0${trackId ?? ''}`;
    if (!account.scopes.has(scopeKey)) {
      account.scopes.set(scopeKey, { projectId, trackId, generation: null, told: new Map() });
    }
  }

  accountKeys(): string[] {
    return [...this.interested.keys()];
  }

  clear(): void {
    this.interested.clear();
  }

  /**
   * Never throws: what fails stays a difference for the next call. `readStates` gives the
   * present limit states, which can change while this reads the agents.
   */
  async announce(accountKey: string, readStates: () => ProviderLimitStates): Promise<void> {
    const projectIds = new Set(
      this.differences(accountKey, readStates()).map(({ scope }) => scope.projectId),
    );
    for (const projectId of projectIds) {
      try {
        // An agent can have changed its account since the scope was added.
        const users = await this.readUsers(accountKey, projectId);
        this.appendDifferences(accountKey, projectId, users, readStates());
      } catch (error) {
        logger.warn(
          { projectId, error: error instanceof Error ? error.name : typeof error },
          'Failed to announce a provider limit',
        );
      }
    }
  }

  private differences(accountKey: string, states: ProviderLimitStates): Difference[] {
    const nowMs = Date.now();
    const present = [...states].filter(([, state]) => !isForgotten(state, nowMs));
    const presentIds = new Set(present.map(([windowId]) => windowId));
    const found: Difference[] = [];
    for (const scope of this.interested.get(accountKey)?.scopes.values() ?? []) {
      if (
        scope.generation !== null &&
        !this.journal.hasGeneration(scope.projectId, scope.generation)
      ) {
        scope.generation = null;
        scope.told.clear();
      }
      // A forgotten state is no recovery, so its told level goes without an entry.
      for (const windowId of scope.told.keys()) {
        if (!presentIds.has(windowId)) scope.told.delete(windowId);
      }
      for (const [windowId, state] of present) {
        if ((scope.told.get(windowId) ?? null) !== state.level) {
          found.push({ scope, windowId, state });
        }
      }
    }
    return found;
  }

  private async readUsers(accountKey: string, projectId: string): Promise<ScopeUsers> {
    const agents = new Map<string | null, number>();
    // A copy of a project that runs on another instance still has agent rows here.
    const binding = await this.storage.getRemoteProjectBinding(projectId);
    if (
      (binding && ROUTED_BINDING_STATES.has(binding.state)) ||
      (await this.storage.isProjectAbandoned(projectId))
    ) {
      return { agents, unresolved: new Set() };
    }
    const { accounts, unresolvedTrackIds } =
      await this.accounts.listEnabledAgentAccounts(projectId);
    const own = accounts.find(({ account }) => account.key === accountKey);
    for (const { trackId } of own?.agents ?? []) {
      agents.set(trackId, (agents.get(trackId) ?? 0) + 1);
    }
    return { agents, unresolved: unresolvedTrackIds };
  }

  /** Must stay synchronous: two overlapping calls would otherwise record one change twice. */
  private appendDifferences(
    accountKey: string,
    projectId: string,
    { agents, unresolved }: ScopeUsers,
    states: ProviderLimitStates,
  ): void {
    const account = this.interested.get(accountKey);
    if (!account) return;
    for (const [key, scope] of account.scopes) {
      if (scope.projectId !== projectId) continue;
      if (!agents.has(scope.trackId) && !unresolved.has(scope.trackId)) account.scopes.delete(key);
    }

    const byWindow = new Map<string, { state: ProviderLimitState; scopes: Scope[] }>();
    for (const { scope, windowId, state } of this.differences(accountKey, states)) {
      if (scope.projectId !== projectId || !agents.has(scope.trackId)) continue;
      const group = byWindow.get(windowId);
      if (group) group.scopes.push(scope);
      else byWindow.set(windowId, { state, scopes: [scope] });
    }
    for (const [windowId, { state, scopes }] of byWindow) {
      // A longer track list becomes `all`, which also reaches tracks without this account.
      for (let start = 0; start < scopes.length; start += 1 + MAX_OTHER_TRACKS) {
        const part = scopes.slice(start, start + 1 + MAX_OTHER_TRACKS);
        const seq = this.journal.append(projectId, {
          kind: 'provider_limit',
          ...(state.level === null
            ? { code: 'cleared', reason: state.recovery }
            : { code: state.level }),
          ref: accountRef(accountKey),
          trackId: part[0].trackId,
          otherTrackIds: part.slice(1).map(({ trackId }) => trackId),
          counters: {
            agents: part.reduce((sum, { trackId }) => sum + (agents.get(trackId) ?? 0), 0),
          },
          details: { provider: account.provider, ...describeWindow(accountKey, state) },
        });
        if (seq !== null) this.markTold(part, windowId, state.level);
      }
    }
  }

  private markTold(scopes: Scope[], windowId: string, level: ProviderLimitLevel | null): void {
    const { generation } = this.journal.readAfter(scopes[0].projectId, null, 0);
    for (const scope of scopes) {
      if (scope.generation !== generation) scope.told.clear();
      scope.generation = generation;
      if (level === null) scope.told.delete(windowId);
      else scope.told.set(windowId, level);
    }
  }
}
