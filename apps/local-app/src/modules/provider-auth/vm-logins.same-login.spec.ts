import { loginFingerprint, sameGrant, sameLogin } from './vm-logins';

const jwt = (claims: object) =>
  ['{}', JSON.stringify(claims), 's']
    .map((part) => Buffer.from(part).toString('base64url'))
    .join('.');
const openai = (user: string, account: string) =>
  jwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: account } });
const subject = (sub: string, iss = 'https://issuer.example') => jwt({ sub, iss });

const codex = (refresh_token: string, tokens: object = {}) => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: `access-${refresh_token}`, refresh_token, ...tokens },
});
const agy = (access_token: string, refresh_token: string) => ({
  token: { access_token, refresh_token, expiry: '2026-12-23T00:00:00Z' },
  auth_method: 'consumer',
});
const oauth = (refresh: string, rest: object = {}) => ({
  type: 'oauth',
  refresh,
  access: `access-${refresh}`,
  expires: 1,
  ...rest,
});

type Case = [name: string, stored: unknown, reported: unknown, result: string];

// Pure comparison of two login texts: every identity shape is cheap to list here only.
describe('sameLogin', () => {
  const check =
    (provider: string) =>
    (_name: string, stored: unknown, reported: unknown, result: string): void => {
      const text = (login: unknown) => (typeof login === 'string' ? login : JSON.stringify(login));
      expect(sameLogin(provider, text(stored), text(reported))).toBe(result);
    };

  const codexCases: Case[] = [
    ['the same refresh token', codex('r1'), codex('r1', { access_token: 'new' }), 'same'],
    [
      // Several people can share one ChatGPT workspace.
      'one workspace without a user',
      codex('r1', { account_id: 'a' }),
      codex('r2', { account_id: 'a' }),
      'unknown',
    ],
    [
      'one workspace with a user on one side only',
      codex('r1', { account_id: 'a', id_token: openai('u', 'a') }),
      codex('r2', { account_id: 'a', id_token: openai('', 'a') }),
      'unknown',
    ],
    [
      'one workspace without a user and with the same refresh token',
      codex('r1', { account_id: 'a' }),
      codex('r1', { account_id: 'a', access_token: 'new' }),
      'same',
    ],
    [
      'a new refresh token of one user in one workspace',
      codex('r1', { id_token: openai('u', 'a') }),
      codex('r2', { id_token: openai('u', 'a') }),
      'same',
    ],
    [
      'a refresh with another plan, email and expiry',
      codex('r1', { id_token: jwt({ iss: 'i', sub: 's', email: 'a@x', plan: 'plus', exp: 1 }) }),
      codex('r2', { id_token: jwt({ iss: 'i', sub: 's', email: 'b@x', plan: 'pro', exp: 2 }) }),
      'same',
    ],
    [
      'another account',
      codex('r1', { account_id: 'a' }),
      codex('r2', { account_id: 'b' }),
      'different',
    ],
    [
      'another user of one workspace',
      codex('r1', { account_id: 'a', id_token: openai('u1', 'a') }),
      codex('r2', { account_id: 'a', id_token: openai('u2', 'a') }),
      'different',
    ],
    [
      'one user in another workspace',
      codex('r1', { id_token: openai('u', 'a') }),
      codex('r2', { id_token: openai('u', 'b') }),
      'different',
    ],
    [
      'one account with another subject',
      codex('r1', { account_id: 'a', id_token: subject('s1') }),
      codex('r2', { account_id: 'a', id_token: subject('s2') }),
      'different',
    ],
    [
      'one subject of another issuer',
      codex('r1', { id_token: subject('s') }),
      codex('r2', { id_token: subject('s', 'https://other.example') }),
      'different',
    ],
    ['a new refresh token without a name', codex('r1'), codex('r2'), 'unknown'],
    [
      'an account that only the stored login names',
      codex('r1', { account_id: 'a' }),
      codex('r2'),
      'unknown',
    ],
    ['an account that only the VM names', codex('r1'), codex('r2', { account_id: 'a' }), 'unknown'],
    [
      'names in different fields',
      codex('r1', { account_id: 'a' }),
      codex('r2', { id_token: subject('s') }),
      'unknown',
    ],
    [
      'only the same issuer',
      codex('r1', { id_token: jwt({ iss: 'i' }) }),
      codex('r2', { id_token: jwt({ iss: 'i' }) }),
      'unknown',
    ],
    [
      'the same ID token text that is no JWT',
      codex('r1', { id_token: 'opaque' }),
      codex('r2', { id_token: 'opaque' }),
      'unknown',
    ],
    [
      'the same refresh token with another account',
      codex('r1', { account_id: 'a' }),
      codex('r1', { account_id: 'b' }),
      'different',
    ],
    [
      'a sign-out that leaves the user in the file',
      codex('r1', { account_id: 'a', id_token: openai('u', 'a') }),
      {
        tokens: {
          access_token: '',
          refresh_token: '',
          account_id: 'a',
          id_token: openai('u', 'a'),
        },
      },
      'unknown',
    ],
    [
      'the same user without the refresh token',
      codex('r1', { id_token: openai('u', 'a') }),
      { tokens: { access_token: 'x2', id_token: openai('u', 'a') } },
      'unknown',
    ],
    ['two empty refresh tokens', codex(''), codex(''), 'unknown'],
    [
      'two empty account IDs',
      codex('r1', { account_id: '' }),
      codex('r2', { account_id: '' }),
      'unknown',
    ],
    [
      'two empty user IDs',
      codex('r1', { id_token: openai('', '') }),
      codex('r2', { id_token: openai('', '') }),
      'unknown',
    ],
    [
      'an API key',
      codex('r1', { account_id: 'a' }),
      { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null },
      'unknown',
    ],
    ['an empty file', codex('r1', { account_id: 'a' }), '', 'unknown'],
    ['a half-written file', codex('r1', { account_id: 'a' }), '{"tokens":{"acc', 'unknown'],
  ];
  it.each(codexCases)('Codex: %s', check('codex'));

  const agyCases: Case[] = [
    ['a new access token', agy('x1', 'g1'), agy('x2', 'g1'), 'same'],
    ['another refresh token', agy('x1', 'g1'), agy('x2', 'g2'), 'unknown'],
    ['two empty refresh tokens', agy('x1', ''), agy('x2', ''), 'unknown'],
    ['an empty file', agy('x1', 'g1'), '', 'unknown'],
  ];
  it.each(agyCases)('Antigravity: %s', check('agy'));

  // Both sides are the text of one entry, as `loginsInFile` and `loginsInPayload` give it.
  const opencodeCases: Case[] = [
    // Some OpenCode methods store a fixed or an empty value there.
    ['the same refresh token', oauth('r1'), oauth('r1', { access: 'new' }), 'unknown'],
    [
      // Of OpenAI this is the workspace, and of other methods it is not known.
      'one account without a user',
      oauth('r1', { accountId: 'a' }),
      oauth('r2', { accountId: 'a' }),
      'unknown',
    ],
    [
      'one account and one JWT subject',
      oauth('r1', { accountId: 'a', access: subject('s') }),
      oauth('r2', { accountId: 'a', access: subject('s') }),
      'same',
    ],
    [
      'one JWT subject with another account',
      oauth('r1', { accountId: 'a', access: subject('s') }),
      oauth('r2', { accountId: 'b', access: subject('s') }),
      'different',
    ],
    [
      'a new refresh token of one JWT subject',
      oauth('r1', { access: subject('s') }),
      oauth('r2', { access: subject('s') }),
      'same',
    ],
    [
      'another account',
      oauth('r1', { accountId: 'a' }),
      oauth('r2', { accountId: 'b' }),
      'different',
    ],
    [
      'one account with another JWT subject',
      oauth('r1', { accountId: 'a', access: subject('s1') }),
      oauth('r2', { accountId: 'a', access: subject('s2') }),
      'different',
    ],
    [
      'one JWT subject of another issuer',
      oauth('r1', { access: subject('s') }),
      oauth('r2', { access: subject('s', 'https://other.example') }),
      'different',
    ],
    ['a new refresh token without a name', oauth('r1'), oauth('r2'), 'unknown'],
    [
      'an account that only one side names',
      oauth('r1', { accountId: 'a' }),
      oauth('r2'),
      'unknown',
    ],
    ['two empty refresh tokens', oauth(''), oauth('', { access: 'new' }), 'unknown'],
    [
      'two empty account IDs',
      oauth('r1', { accountId: '' }),
      oauth('r2', { accountId: '' }),
      'unknown',
    ],
  ];
  it.each(opencodeCases)('OpenCode: %s', check('opencode:xai'));

  const copilotCases: Case[] = [
    ['the same GitHub token', oauth('r1'), oauth('r1', { access: 'new' }), 'same'],
    ['another GitHub token', oauth('r1'), oauth('r2'), 'unknown'],
  ];
  it.each(copilotCases)('OpenCode Copilot: %s', check('opencode:github-copilot'));

  const consoleCases: Case[] = [
    [
      'a new refresh token of one user',
      oauth('r1', { accountId: 'u' }),
      oauth('r2', { accountId: 'u' }),
      'same',
    ],
    ['another user', oauth('r1', { accountId: 'u' }), oauth('r2', { accountId: 'v' }), 'different'],
  ];
  it.each(consoleCases)('OpenCode Console: %s', check('opencode:opencode'));
});

describe('sameGrant', () => {
  const user = { id_token: openai('u', 'a') };

  it.each([
    ['the same refresh token', codex('r1'), codex('r1', { access_token: 'new' }), true],
    ['a new refresh token of one user', codex('r1', user), codex('r2', user), false],
    ['two empty refresh tokens of one user', codex('', user), codex('', user), false],
    [
      'the same refresh token with another account',
      codex('r1', { account_id: 'a' }),
      codex('r1', { account_id: 'b' }),
      false,
    ],
  ])('%s', (_name, stored, reported, result) => {
    expect(sameGrant('codex', JSON.stringify(stored), JSON.stringify(reported))).toBe(result);
  });
});

describe('loginFingerprint', () => {
  const id = (login: unknown, operation = 'op-1', name = 'codex') =>
    loginFingerprint(operation, {
      name,
      content: typeof login === 'string' ? login : JSON.stringify(login),
    });
  const user = (refresh: string, account = 'a') =>
    codex(refresh, { account_id: account, id_token: openai('u', account) });

  it.each([
    ['a refresh of a login that names its user', user('r1'), user('r2')],
    ['a new access token', codex('r1'), codex('r1', { access_token: 'new' })],
  ])('stays for %s', (_name, before, after) => {
    expect(id(after)).toBe(id(before));
  });

  it.each([
    ['another refresh token of a login without a user', codex('r1'), codex('r2')],
    [
      'another refresh token of a login that names only its workspace',
      codex('r1', { account_id: 'a' }),
      codex('r2', { account_id: 'a' }),
    ],
    ['another workspace of one user', user('r1'), user('r1', 'b')],
    [
      'another account next to the same refresh token',
      codex('r1', { account_id: 'a' }),
      codex('r1', { account_id: 'b' }),
    ],
    ['another content without any name', codex(''), codex('', { access_token: 'other' })],
    ['another half-written file', '{"tokens":{"a', '{"tokens":{"b'],
  ])('changes for %s', (_name, before, after) => {
    expect(id(after)).not.toBe(id(before));
  });

  it('differs between operations and names, and holds 128 bits', () => {
    const login = codex('r1');
    expect(new Set([id(login), id(login, 'op-2'), id(login, 'op-1', 'agy')]).size).toBe(3);
    expect(id(login)).toMatch(/^[0-9a-f]{32}$/);
  });
});
