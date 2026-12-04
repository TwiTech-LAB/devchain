import { ValidationError } from '../../../common/errors/error-types';

export function configNotFound(configId: string): ValidationError {
  return new ValidationError('Provider config not found', { code: 'CONFIG_NOT_FOUND', configId });
}

/** The config's own profile may belong to another project. */
export function configProfileMismatch(configId: string, profileId: string): ValidationError {
  return new ValidationError('Provider config does not belong to the selected profile', {
    code: 'CONFIG_PROFILE_MISMATCH',
    configId,
    expectedProfileId: profileId,
  });
}
