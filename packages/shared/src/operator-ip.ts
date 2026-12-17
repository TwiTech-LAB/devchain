import type { BlockList } from 'node:net';

// The shared barrel is also loaded by browsers. Only the two Node servers evaluate IP policy.
type IpFamily = 'ipv4' | 'ipv6';
export type IpAddress = { value: string; family: IpFamily };

export function parseIp(value: string | null | undefined): IpAddress | null {
  if (!value) return null;
  const { isIP, SocketAddress } = process.getBuiltinModule('node:net');
  const version = isIP(value);
  if (version === 4) return { value, family: 'ipv4' };
  if (version !== 6) return null;
  const canonical = new SocketAddress({ address: value, family: 'ipv6' }).address;
  const mappedPrefix = '::ffff:';
  if (canonical.startsWith(mappedPrefix)) {
    const suffix = canonical.slice(mappedPrefix.length);
    if (isIP(suffix) === 4) return { value: suffix, family: 'ipv4' };
  }
  return { value: canonical, family: 'ipv6' };
}

export function buildAllowlist(entries: string[]): Record<IpFamily, BlockList> {
  // BlockList can match IPv4 against IPv6 rules. Keep the two address families separate.
  const { BlockList } = process.getBuiltinModule('node:net');
  const lists = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const entry of entries) {
    const [address, mask, extra] = entry.split('/');
    const ip = parseIp(address);
    const isIpv6 = address.includes(':');
    const maxPrefix = isIpv6 ? 128 : 32;
    const prefix = mask === undefined ? maxPrefix : Number(mask);
    if (
      !ip ||
      extra !== undefined ||
      (mask !== undefined && !/^\d{1,3}$/.test(mask)) ||
      prefix > maxPrefix
    ) {
      throw new InvalidOperatorAddress(entry);
    }

    const mappedIpv4 = isIpv6 && ip.family === 'ipv4';
    if (mappedIpv4 && prefix < 96) {
      lists.ipv6.addSubnet(address, prefix, 'ipv6');
    } else {
      lists[ip.family].addSubnet(ip.value, prefix - (mappedIpv4 ? 96 : 0), ip.family);
    }
  }
  return lists;
}

export class InvalidOperatorAddress extends Error {
  constructor(readonly entry: string) {
    super('Invalid operator address');
  }
}

export function operatorProgressIpAllowed(clientIp: string, allowlist: string[]): boolean {
  const ip = parseIp(clientIp);
  if (!ip || !Array.isArray(allowlist)) return false;
  try {
    return (
      allowlist.length === 0 || buildAllowlist(allowlist)[ip.family].check(ip.value, ip.family)
    );
  } catch {
    return false;
  }
}
