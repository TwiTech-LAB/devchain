import { buildOperatorAllowlist, InvalidOperatorAddress, type IpAddress } from '@devchain/shared';
import { AppError } from '../../common/errors/error-types';

export { parseOperatorIp as parseIp, type IpAddress } from '@devchain/shared';

export function buildAllowlist(entries: string[]) {
  try {
    return buildOperatorAllowlist(entries);
  } catch (error) {
    if (!(error instanceof InvalidOperatorAddress)) throw error;
    const { entry } = error;
    const printable = entry.replace(/dc[lo]_[a-z0-9_-]{43}/gi, '[redacted]');
    throw new AppError(
      `Invalid public allowlist entry ${JSON.stringify(printable)}.`,
      'OPERATOR_INVALID_ALLOWLIST_ENTRY',
      400,
    );
  }
}

export function isIpAllowed(ip: IpAddress | null, entries: string[]): boolean {
  if (entries.length === 0) return true;
  if (!ip) return false;
  try {
    return buildAllowlist(entries)[ip.family].check(ip.value, ip.family);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'OPERATOR_INVALID_ALLOWLIST_ENTRY')
      throw error;
    return false;
  }
}
