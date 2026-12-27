/**
 * File and folder names that commonly hold credentials. A path with such a segment
 * is outside the file set: it is never listed, matched, counted or served.
 */
export const SECRET_NAME_RULES = {
  exact: [
    '.env',
    '.envrc',
    '.npmrc',
    '.netrc',
    '_netrc',
    '.pypirc',
    '.pgpass',
    '.my.cnf',
    '.git-credentials',
    '.htpasswd',
    '.vault-token',
    'credentials.json',
    'credentials.yml.enc',
    'secrets.yml',
    'secrets.yaml',
    'secrets.json',
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
  ],
  /** `.env.*` and `*.env`, unless the name ends with one of `envTemplateSuffixes`. */
  envTemplateSuffixes: ['.example', '.sample', '.template', '.schema', '.dist'],
  extensions: ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk', '.ovpn'],
  /** SSH key names; a `.pub` file is a public key. */
  sshKeyPrefixes: ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'],
  /** `*<part>*.json`. */
  jsonParts: ['service-account', 'service_account'],
  /** `*<part>*`. */
  parts: ['kubeconfig', '.tfstate', '.tfvars'],
} as const;

const EXACT = new Set<string>(SECRET_NAME_RULES.exact);

/** True when `name`, one path segment, is on the secret-name list (case-insensitive). */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (EXACT.has(lower)) return true;
  if (
    (lower.startsWith('.env.') || lower.endsWith('.env')) &&
    !SECRET_NAME_RULES.envTemplateSuffixes.some((suffix) => lower.endsWith(suffix))
  ) {
    return true;
  }
  if (SECRET_NAME_RULES.extensions.some((extension) => lower.endsWith(extension))) return true;
  if (
    SECRET_NAME_RULES.sshKeyPrefixes.some((prefix) => lower.startsWith(prefix)) &&
    !lower.endsWith('.pub')
  ) {
    return true;
  }
  if (lower.endsWith('.json') && SECRET_NAME_RULES.jsonParts.some((part) => lower.includes(part)))
    return true;
  return SECRET_NAME_RULES.parts.some((part) => lower.includes(part));
}
