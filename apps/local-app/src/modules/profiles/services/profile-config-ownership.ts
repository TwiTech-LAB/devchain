import { NotFoundError } from '../../../common/errors/error-types';
import type { ProfileProviderConfigStorage } from '../../storage/interfaces/storage.interface';
import type { ProfileProviderConfig } from '../../storage/models/domain.models';
import { configNotFound, configProfileMismatch } from '../../storage/models/profile-config-errors';

export function pickAgentProviderConfig(
  configs: readonly ProfileProviderConfig[],
  providerConfigId: string | null | undefined,
): ProfileProviderConfig | undefined {
  return configs.find((config) => config.id === providerConfigId) ?? configs[0];
}

/**
 * The config, when it exists and belongs to `profileId`. Only "config does not exist" is
 * CONFIG_NOT_FOUND; other storage failures pass through.
 */
export async function getProfileConfigOrThrow(
  storage: Pick<ProfileProviderConfigStorage, 'getProfileProviderConfig'>,
  configId: string,
  profileId: string,
): Promise<ProfileProviderConfig> {
  let config: ProfileProviderConfig;
  try {
    config = await storage.getProfileProviderConfig(configId);
  } catch (error) {
    if (error instanceof NotFoundError) throw configNotFound(configId);
    throw error;
  }
  if (config.profileId !== profileId) throw configProfileMismatch(configId, profileId);
  return config;
}
