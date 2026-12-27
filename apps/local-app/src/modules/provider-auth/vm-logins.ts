import { createHash } from 'node:crypto';
import type { ProviderAuthPayload } from '../storage/models/domain.models';
import { opencodeEntries, PROVIDER_AUTH_ADAPTERS } from './provider-auth-adapters';

/** One login by name: `codex`, or `opencode:<provider id>`, because OpenCode keeps one for each id. */
export interface NamedLogin {
  name: string;
  content: string;
}

/** A stored login that a save from the VM did not refresh, because the VM has another login or none. */
export interface KeptLogin {
  entryId: string;
  name: string;
  reason: 'other-login' | 'no-login';
}

/**
 * The logins in a VM login file that are lost with the VM unless DevChain stores them. A reusable
 * API key is none of them. Content that cannot be read counts as a login.
 */
export function loginsInFile(provider: string, content: string): NamedLogin[] {
  if (content.trim() === '') return [];
  let file: unknown;
  try {
    file = JSON.parse(content);
  } catch {
    return [{ name: provider, content }];
  }
  if (!isRecord(file)) return [{ name: provider, content }];
  if (PROVIDER_AUTH_ADAPTERS[provider]?.payloadKind === 'opencode-entry') {
    return Object.entries(file)
      .filter(
        ([, entry]) =>
          isRecord(entry) && entry.type === 'oauth' && holdsCredential(provider, entry),
      )
      .map(([id, entry]) => ({ name: `${provider}:${id}`, content: JSON.stringify(entry) }));
  }
  return holdsCredential(provider, file) ? [{ name: provider, content }] : [];
}

/** The same names for a stored entry, so that both sides can be compared. */
export function loginsInPayload(provider: string, payload: ProviderAuthPayload): NamedLogin[] {
  if (payload.payloadKind === 'files') return [{ name: provider, content: payload.content }];
  return Object.entries(opencodeEntries(payload)).map(([id, entry]) => ({
    name: `${provider}:${id}`,
    content: JSON.stringify(entry),
  }));
}

/** The provider of a login name. */
export function providerOfLogin(name: string): string {
  return name.split(':', 1)[0];
}

/**
 * Whether two texts of the login `name` belong to one account. Only `same` allows the reported text
 * to replace the stored one: `unknown` keeps the stored login, because it can be the only copy.
 */
export function sameLogin(
  name: string,
  stored: string,
  reported: string,
): 'same' | 'different' | 'unknown' {
  const before = readLogin(name, stored);
  const after = readLogin(name, reported);
  const common = Object.keys(before.identifiers).filter((key) => key in after.identifiers);
  // A contradiction wins over every match, also over the same refresh token.
  if (common.some((key) => before.identifiers[key] !== after.identifiers[key])) return 'different';
  if (!after.holdsCredential || (before.refreshToken && !after.refreshToken)) return 'unknown';
  if (common.some((key) => PROVING_IDENTIFIERS.has(key))) return 'same';
  return REFRESH_TOKEN_PROVES_LOGIN.has(name) &&
    before.refreshToken &&
    before.refreshToken === after.refreshToken
    ? 'same'
    : 'unknown';
}

/** The same login with the same refresh token: the stored copy still works without the VM. */
export function sameGrant(name: string, stored: string, reported: string): boolean {
  const { refreshToken } = readLogin(name, stored);
  return (
    refreshToken !== null &&
    refreshToken === readLogin(name, reported).refreshToken &&
    sameLogin(name, stored, reported) === 'same'
  );
}

/**
 * What makes this login the one that it is. A normal refresh keeps it when the login names its
 * user. `proof` says which value it is, so that a token never equals an account.
 */
function loginIdentity(
  name: string,
  content: string,
): { proof: 'user' | 'refresh-token' | 'content'; value: unknown } {
  const { identifiers, refreshToken } = readLogin(name, content);
  if (Object.keys(identifiers).some((key) => PROVING_IDENTIFIERS.has(key))) {
    return { proof: 'user', value: identifiers };
  }
  return refreshToken
    ? { proof: 'refresh-token', value: [identifiers, refreshToken] }
    : { proof: 'content', value: content };
}

/**
 * Names one login in one operation without telling whose it is. The random operation id is part of
 * it, so fingerprints of two operations cannot be compared.
 */
export function loginFingerprint(operationId: string, { name, content }: NamedLogin): string {
  const { proof, value } = loginIdentity(name, content);
  return createHash('sha256')
    .update(JSON.stringify([operationId, name, proof, value]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * The identifiers that prove a login, because each one names a single user. Every other identifier
 * only shows that two logins differ: `account` and `chatgptAccount` can name a ChatGPT workspace,
 * which several people share.
 */
const PROVING_IDENTIFIERS: ReadonlySet<string> = new Set(['subject', 'chatgptUser', 'consoleUser']);

/**
 * Logins whose refresh token alone proves the account. Add an OpenCode provider only when its
 * sign-in method is known to store a real token there: some store an empty or a fixed value.
 */
const REFRESH_TOKEN_PROVES_LOGIN: ReadonlySet<string> = new Set([
  // Google keeps the refresh token when it renews the access token.
  'agy',
  // OpenAI replaces the token on each use, so an equal token is the same grant.
  'codex',
  // OpenCode stores the GitHub token itself as both the access and the refresh token.
  'opencode:github-copilot',
]);

interface LoginFacts {
  /** Only identifiers that a refresh cannot change; a plan, an email or a label is none. */
  identifiers: Record<string, string>;
  refreshToken: string | null;
  holdsCredential: boolean;
}

function readLogin(name: string, content: string): LoginFacts {
  const provider = providerOfLogin(name);
  const login = parseRecord(content);
  const candidates: Record<string, unknown> = {};
  let refreshToken: unknown;
  if (provider === 'codex') {
    const tokens = isRecord(login.tokens) ? login.tokens : {};
    const claims = jwtClaims(tokens.id_token);
    const openai = claims['https://api.openai.com/auth'];
    refreshToken = tokens.refresh_token;
    candidates.account = tokens.account_id;
    candidates.subject = subjectOf(claims);
    if (isRecord(openai)) {
      candidates.chatgptAccount = openai.chatgpt_account_id;
      candidates.chatgptUser = openai.chatgpt_user_id;
    }
  } else if (provider === 'agy') {
    refreshToken = isRecord(login.token) ? login.token.refresh_token : null;
  } else if (provider === 'opencode') {
    refreshToken = login.refresh;
    // The Console method stores its user there, the ChatGPT methods the workspace.
    candidates[name === 'opencode:opencode' ? 'consoleUser' : 'account'] = login.accountId;
    candidates.subject = subjectOf(jwtClaims(login.access));
  }
  return {
    identifiers: Object.fromEntries(
      Object.entries(candidates).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
      ),
    ),
    refreshToken: typeof refreshToken === 'string' && refreshToken !== '' ? refreshToken : null,
    holdsCredential: holdsCredential(provider, login),
  };
}

/** A subject is unique only together with its issuer. */
function subjectOf({ iss, sub }: Record<string, unknown>): string | null {
  return typeof iss === 'string' && iss && typeof sub === 'string' && sub
    ? JSON.stringify([iss, sub])
    : null;
}

/** Decoded, not verified: the claims only compare two logins and never grant an access. */
function jwtClaims(token: unknown): Record<string, unknown> {
  const parts = typeof token === 'string' ? token.split('.') : [];
  return parts.length === 3 ? parseRecord(Buffer.from(parts[1], 'base64url').toString('utf8')) : {};
}

function parseRecord(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

/** Fields that stay in a login file after a sign-out or next to an API key; they give no access. */
const NO_CREDENTIAL_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  codex: new Set(['OPENAI_API_KEY', 'auth_mode', 'last_refresh', 'account_id', 'id_token']),
  agy: new Set(['auth_method', 'expiry', 'token_type']),
  opencode: new Set(['type', 'expires', 'accountId', 'enterpriseUrl', 'methodID', 'metadata']),
};

function holdsCredential(provider: string, value: unknown): boolean {
  if (!isRecord(value)) return value !== null && value !== '';
  return Object.entries(value).some(
    ([key, field]) => !NO_CREDENTIAL_FIELDS[provider]?.has(key) && holdsCredential(provider, field),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
