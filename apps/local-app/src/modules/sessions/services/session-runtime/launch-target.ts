import { AgentDisabledError, ValidationError } from '../../../../common/errors/error-types';
import {
  getProfileConfigOrThrow,
  pickAgentProviderConfig,
} from '../../../profiles/services/profile-config-ownership';
import type { StorageService } from '../../../storage/interfaces/storage.interface';
import type { Agent, Epic, Provider } from '../../../storage/models/domain.models';

export type LaunchTargetStorage = Pick<
  StorageService,
  | 'getProject'
  | 'getAgentProfile'
  | 'getProfileProviderConfig'
  | 'listProfileProviderConfigsByProfile'
  | 'getProvider'
  | 'getProviderEnvForProject'
>;

export async function getLaunchAgentInProject(
  storage: Pick<StorageService, 'getAgent'>,
  agentId: string,
  projectId: string,
): Promise<Agent> {
  const agent = await storage.getAgent(agentId);
  if (agent.projectId !== projectId) {
    throw new ValidationError('Agent does not belong to the specified project', {
      agentId,
      projectId,
    });
  }
  return agent;
}

/** The refusal of a provider binary entry that no lookup found, for readiness and copies. */
export function binaryNotFound(
  provider: Pick<Provider, 'id' | 'name'>,
  binPath: string,
  message = 'Provider binary not found: ' + binPath,
): ValidationError {
  return new ValidationError(message, {
    providerId: provider.id,
    providerName: provider.name,
    reason: 'binary_not_found',
    binPath,
  });
}

interface LaunchTargetOptions {
  switchConfigId?: string;
  readEpic?: () => Promise<Epic | null>;
  checkProvider?: (provider: Provider) => void;
  /** The restore check before acquiring the agent locks only validates the provider. */
  includeProviderEnv?: boolean;
}

export async function resolveSessionLaunchTarget(
  storage: LaunchTargetStorage,
  agent: Agent,
  { switchConfigId, readEpic, checkProvider, includeProviderEnv = true }: LaunchTargetOptions = {},
) {
  if (agent.disabled) throw new AgentDisabledError(agent);
  const project = await storage.getProject(agent.projectId);
  const epic = readEpic ? await readEpic() : null;
  const profile = await storage.getAgentProfile(agent.profileId);
  const config =
    switchConfigId !== undefined
      ? await getProfileConfigOrThrow(storage, switchConfigId, profile.id)
      : pickAgentProviderConfig(
          await storage.listProfileProviderConfigsByProfile(profile.id),
          agent.providerConfigId,
        );

  if (!config) {
    throw new ValidationError('Profile has no provider configurations', { profileId: profile.id });
  }

  const provider = await storage.getProvider(config.providerId);
  checkProvider?.(provider);
  const providerEnv = includeProviderEnv
    ? storage.getProviderEnvForProject(provider.id, project.id)
    : null;
  return {
    agent,
    project,
    epic,
    profile,
    provider: { ...provider, env: provider.env && { ...provider.env } },
    configId: config.id,
    options: config.options,
    configEnv: config.env && { ...config.env },
    configModel: config.model,
    configEffort: config.effort,
    providerEnv: providerEnv && { ...providerEnv },
  };
}

export type SessionLaunchTarget = Awaited<ReturnType<typeof resolveSessionLaunchTarget>>;
