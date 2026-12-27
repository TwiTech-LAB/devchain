import { loginsInFile } from './vm-logins';

// A pure function over raw file text, so a unit test sees every shape the CLIs write.
describe('loginsInFile', () => {
  const names = (provider: string, file: unknown) =>
    loginsInFile(provider, typeof file === 'string' ? file : JSON.stringify(file)).map(
      ({ name }) => name,
    );
  const oauth = { type: 'oauth', refresh: 'r' };

  it.each([
    [
      'a Codex account',
      'codex',
      { OPENAI_API_KEY: null, tokens: { refresh_token: 'r' } },
      ['codex'],
    ],
    [
      'a Codex account next to an API key',
      'codex',
      { OPENAI_API_KEY: 'k', tokens: { id: 'i' } },
      ['codex'],
    ],
    ['a Codex credential of an unknown kind', 'codex', { auth_mode: 'x', other: 'c' }, ['codex']],
    [
      'only a Codex API key',
      'codex',
      { auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null },
      [],
    ],
    ['a Codex file with empty tokens', 'codex', { OPENAI_API_KEY: 'k', tokens: { id: '' } }, []],
    ['an Antigravity account', 'agy', { token: { refresh: 'r' } }, ['agy']],
    ['an empty file', 'agy', '', []],
    ['a file that is not JSON', 'codex', '{"tokens"', ['codex']],
    [
      'OpenCode API keys',
      'opencode',
      { a: { type: 'api', key: 'k' }, b: { type: 'wellknown' } },
      [],
    ],
    [
      'an OpenCode account next to a key',
      'opencode',
      { a: { type: 'api' }, xai: oauth },
      ['opencode:xai'],
    ],
    ['an OpenCode file that is not JSON', 'opencode', 'x', ['opencode']],
  ])('%s', (_case, provider, file, expected) => {
    expect(names(provider, file)).toEqual(expected);
  });
});
