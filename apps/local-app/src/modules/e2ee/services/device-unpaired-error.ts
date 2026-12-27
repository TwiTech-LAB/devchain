import { getEnvConfig } from '../../../common/config/env.config';
import { AppError } from '../../../common/errors/error-types';
import { isClaimedHost } from '../../remotes/host-api-key';
import {
  UNPAIRED_ON_PAGE,
  type UnpairedDevice,
} from '../../storage/local/helpers/unpaired-devices';

/**
 * The refusal for a phone that the user un-paired. The phone app shows this text and stops its
 * retries because of the code. The text must not start with "E2EE": the app would then show
 * "Encryption is reconnecting".
 *
 * On a VM the un-pair can come only from Home. One scan at Home ends it, so the text is that of Home.
 */
export function deviceUnpairedError(entry: UnpairedDevice | undefined): AppError {
  const onVm = isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR);
  const start =
    onVm && (!entry || UNPAIRED_ON_PAGE in entry.by)
      ? 'You un-paired this phone on this VM. In DevChain on your computer, open Cloud > Account, select this VM, and select Sign in mobile device.'
      : 'You un-paired this phone on the computer. To use it again, open Cloud > Account in DevChain on the computer and select Sign in mobile device.';
  return new AppError(
    `${start} Then open Preferences > Link DevChain Desktop on this phone and scan the code.`,
    'WORKSPACE_DEVICE_PAIRING_REQUIRED',
    409,
    { reason: 'device-unpaired' },
  );
}
