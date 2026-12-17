import { normalizeHttpBaseUrl, OPERATOR_HELPER_NAME } from '@devchain/shared';
import { getEnvConfig } from '../../common/config/env.config';
import { readHelperInstallPins, type HelperInstallPins } from './operator-helper-install-pins';

const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildHelperInstallBlock(
  offer: string,
  pins: HelperInstallPins = readHelperInstallPins(),
  registry = getEnvConfig().HOST_NPM_REGISTRY ?? DEFAULT_NPM_REGISTRY,
): string {
  // Only LAN helper builds share the private registry used for VM installation.
  const base = normalizeHttpBaseUrl(
    /-lan\.\d+$/.test(pins.version) ? registry : DEFAULT_NPM_REGISTRY,
  );
  if (base === null) throw new Error('Invalid npm registry URL for the DevChain helper.');
  const archive = `${base}/${OPERATOR_HELPER_NAME}/-/${OPERATOR_HELPER_NAME}-${pins.version}.tgz`;

  // Extract only the required entries to regular files, without applying archive paths or modes.
  return `(
# Cloud agents, keep proxy/TLS settings (no env -i).
# Pairing failed? Check https://api.devchain.cc/ready with Node fetch (expect 200).
set +x
set -eu
umask 077
work=$(mktemp -d "\${TMPDIR:-/tmp}/devchain-helper.XXXXXXXX") || exit 1
trap 'rm -rf -- "$work"' 0
trap 'exit 1' HUP INT TERM
cd "$work" || exit 1
curl --fail --silent --show-error --location --proto '=https,http' --proto-redir '=https,http' --output helper.tgz ${shellQuote(archive)} || exit 1
mkdir -p package/dist || exit 1
tar -xOzf helper.tgz package/dist/helper.mjs > package/dist/helper.mjs || exit 1
tar -xOzf helper.tgz package/install.sh > package/install.sh || exit 1
printf '%s  %s\\n' ${shellQuote(pins.helperSha256)} package/dist/helper.mjs ${shellQuote(pins.installSha256)} package/install.sh > SHA256SUMS || exit 1
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c SHA256SUMS || exit 1
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 -c SHA256SUMS || exit 1
else
  printf '%s\\n' 'Install sha256sum or shasum to verify the DevChain helper.' >&2
  exit 1
fi
DEVCHAIN_HELPER_OFFER=${shellQuote(offer)} sh package/install.sh
)`;
}
