import { Inject, Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { pickAgentProviderConfig } from '../../profiles/services/profile-config-ownership';
import { STORAGE_SERVICE, type StorageService } from '../../storage/interfaces/storage.interface';
import type { Agent, ProfileProviderConfig, Provider } from '../../storage/models/domain.models';
import type { ProviderUsageAccount } from '../provider-usage.types';
import {
  buildEffectiveEnv,
  compareUsageAccounts,
  resolveUsageAccount,
} from './provider-usage-accounts';

const logger = createLogger('ProviderUsageAccountsService');

export interface ResolvedUsageAccount {
  account: ProviderUsageAccount;
  env: Readonly<Record<string, string>>;
  binPath: string | null;
}

/** What a launch of the agent would run now. */
export interface AgentCli {
  providerName: string;
  env: Readonly<Record<string, string>>;
  binPath: string | null;
}

export interface AgentsOfUsageAccount {
  account: ProviderUsageAccount;
  agents: Array<Pick<Agent, 'id' | 'trackId'>>;
}

export interface EnabledAgentAccounts {
  accounts: AgentsOfUsageAccount[];
  /** Tracks (null is Main) with an agent that is left out because its lookup failed. */
  unresolvedTrackIds: ReadonlySet<string | null>;
}

type AccountsStorage = Pick<
  StorageService,
  | 'getProject'
  | 'listAgents'
  | 'getAgent'
  | 'listProfileProviderConfigsByProfile'
  | 'getProvider'
  | 'getProviderEnvForProject'
>;

/** Lookups shared by the agents of one project list or one timer tick. */
export interface ResolveMemo {
  configsByProfile: Map<string, Promise<ProfileProviderConfig[]>>;
  providers: Map<string, Promise<Provider>>;
  /** Keyed by provider config and project: agents that share both share the account. */
  results: Map<string, ResolvedUsageAccount | null>;
}

@Injectable()
export class ProviderUsageAccountsService {
  constructor(@Inject(STORAGE_SERVICE) private readonly storage: AccountsStorage) {}

  /** One entry per distinct account, ordered claude, codex, agy. */
  async listForProject(projectId: string): Promise<ResolvedUsageAccount[]> {
    await this.storage.getProject(projectId);
    const { items: agents } = await this.storage.listAgents(projectId, 'all');
    const memo = createMemo();
    const byKey = new Map<string, ResolvedUsageAccount>();
    for (const agent of agents) {
      const resolved = await this.resolveAgent(agent, memo);
      if (resolved && !byKey.has(resolved.account.key)) byKey.set(resolved.account.key, resolved);
    }
    return [...byKey.values()].sort((a, b) => compareUsageAccounts(a.account, b.account));
  }

  /** The accounts of the project's enabled agents, Main and tracks, in the same order. */
  async listEnabledAgentAccounts(projectId: string): Promise<EnabledAgentAccounts> {
    const { items: agents } = await this.storage.listAgents(projectId, 'all', {
      excludeDisabled: true,
    });
    const memo = createMemo();
    const byKey = new Map<string, AgentsOfUsageAccount>();
    const unresolvedTrackIds = new Set<string | null>();
    for (const agent of agents) {
      let account: ProviderUsageAccount | undefined;
      try {
        account = (await this.resolveAgent(agent, memo))?.account;
      } catch (error) {
        // Its provider or profile can be replaced at this moment.
        logger.debug(
          { agentId: agent.id, error: error instanceof Error ? error.name : typeof error },
          'Skipping an agent without a readable account',
        );
        unresolvedTrackIds.add(agent.trackId);
      }
      if (!account) continue;
      const { id, trackId } = agent;
      const known = byKey.get(account.key);
      if (known) known.agents.push({ id, trackId });
      else byKey.set(account.key, { account, agents: [{ id, trackId }] });
    }
    return {
      accounts: [...byKey.values()].sort((a, b) => compareUsageAccounts(a.account, b.account)),
      unresolvedTrackIds,
    };
  }

  async resolveForAgent(
    agentId: string,
    memo: ResolveMemo = createMemo(),
  ): Promise<(ResolvedUsageAccount & { agent: Agent }) | null> {
    const agent = await this.storage.getAgent(agentId);
    const resolved = await this.resolveAgent(agent, memo);
    return resolved && { ...resolved, agent };
  }

  /** Also for an agent without a usage account. Null when its profile has no provider config. */
  async resolveCliForAgent(agentId: string): Promise<AgentCli | null> {
    const agent = await this.storage.getAgent(agentId);
    const memo = createMemo();
    const config = await this.pickConfig(agent, memo);
    return config && this.resolveCli(agent, config, memo);
  }

  private async resolveAgent(
    agent: Agent,
    memo: ResolveMemo,
  ): Promise<ResolvedUsageAccount | null> {
    const config = await this.pickConfig(agent, memo);
    if (!config) return null;
    const resultKey = `${config.id}\0${agent.projectId}`;
    const known = memo.results.get(resultKey);
    if (known !== undefined) return known;

    const { providerName, env, binPath } = await this.resolveCli(agent, config, memo);
    const account = resolveUsageAccount(providerName, env);
    const resolved = account ? { account, env, binPath } : null;
    memo.results.set(resultKey, resolved);
    return resolved;
  }

  /** Picks the provider config the way a launch does. */
  private async pickConfig(agent: Agent, memo: ResolveMemo): Promise<ProfileProviderConfig | null> {
    let configs = memo.configsByProfile.get(agent.profileId);
    if (!configs) {
      configs = this.storage.listProfileProviderConfigsByProfile(agent.profileId);
      memo.configsByProfile.set(agent.profileId, configs);
    }
    return pickAgentProviderConfig(await configs, agent.providerConfigId) ?? null;
  }

  private async resolveCli(
    agent: Agent,
    config: ProfileProviderConfig,
    memo: ResolveMemo,
  ): Promise<AgentCli> {
    let provider = memo.providers.get(config.providerId);
    if (!provider) {
      provider = this.storage.getProvider(config.providerId);
      memo.providers.set(config.providerId, provider);
    }
    const { id, name, binPath } = await provider;
    const env = buildEffectiveEnv(
      process.env,
      this.storage.getProviderEnvForProject(id, agent.projectId),
      config.env,
    );
    return { providerName: name, env, binPath };
  }
}

export function createMemo(): ResolveMemo {
  return { configsByProfile: new Map(), providers: new Map(), results: new Map() };
}
