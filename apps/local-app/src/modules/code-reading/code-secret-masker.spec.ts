import { countLines, maskCodeSecrets } from './code-secret-masker';

// Pure functions over text: unit tests are the cheapest layer that exercises every rule.
const key = (kind: string) =>
  [
    `-----BEGIN ${kind}PRIVATE KEY-----`,
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
    'q2JvZ4dY9x==',
    `-----END ${kind}PRIVATE KEY-----`,
  ].join('\n');

const masked: Array<[string, string, string]> = [
  [
    'closed key block',
    `before\n${key('RSA ')}\nafter`,
    'before\n[secret]\n[secret]\n[secret]\n[secret]\nafter',
  ],
  [
    'key block inside one string',
    `pem = "${key('').replaceAll('\n', '\\n')}";`,
    'pem = "[secret]";',
  ],
  ['URL credential', 'url: "https://alice:pa55@db.test/x"', 'url: "https://[secret]@db.test/x"'],
  ...[
    'dco_a1b2c3d4e5f6',
    'dck_Q2xpZW50U2VjcmV0',
    'sk-proj-a1b2c3d4e5f6',
    'sk_test_a1b2c3d4e5f6',
    'rk_live_a1b2c3d4e5f6',
    ...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((prefix) => `${prefix}_A1b2C3d4E5f6G7h8`),
    'github_pat_11ABCDEFG0123456789',
    'glpat-A1b2C3d4E5f6G7h8',
    ...['xoxb', 'xoxa', 'xoxp', 'xoxr', 'xoxs'].map((prefix) => `${prefix}-1234567890-abcdef`),
    'npm_A1b2C3d4E5f6G7h8I9j0',
    'hf_A1b2C3d4E5f6G7h8I9j0',
    'AIzaSyA1b2C3d4E5f6G7h8',
    'ya29.A0ARrdaM-a1b2c3d4',
    'AKIAIOSFODNN7EXAMPLE',
    'ASIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
  ].map((token): [string, string, string] => [
    `token format ${token.slice(0, 5)}`,
    `use(${token})`,
    'use([secret])',
  ]),
  [
    'authorization header literal with a scheme',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    'Authorization: Bearer [secret]',
  ],
  [
    'quoted authorization header without a scheme',
    `{ "authorization": "a1b2c3d4e5f6g7h8i9" }`,
    `{ "authorization": "[secret]" }`,
  ],
  [
    'proxy authorization header',
    'Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'Proxy-Authorization: Basic [secret]',
  ],
  ['quoted credential assignment', `password = "hunter2"`, `password = "[secret]"`],
  ['single-quoted credential key', `{ 'client_secret': 'abc' }`, `{ 'client_secret': '[secret]' }`],
  ['template-literal credential', 'const apiKey = `xyz`;', 'const apiKey = `[secret]`;'],
  ['Go short assignment', 'token := "abc"', 'token := "[secret]"'],
  ['unquoted credential assignment', 'API_KEY=abc123def456ghi789', 'API_KEY=[secret]'],
  ['unquoted YAML credential', 'client_secret: 9f8e7d6c5b4a39281706', 'client_secret: [secret]'],
];

const unchanged: Array<[string, string]> = [
  ['identifier value', 'const key = row.id'],
  ['type annotation', 'token: string'],
  ['property path', 'apiKey: process.env.API_KEY'],
  ['call', 'secret = generateSecret()'],
  ['long identifier without a digit', 'authorization: authorizationHeaderValue'],
  ['comparison', 'if (token === "abc") return;'],
  ['empty literal', `password = ''`],
  ['prefixed names', 'process.env.npm_config_cache; hf_hub_download(repo); sk-learn-tutorial'],
  ['header built from a variable', 'Authorization: `Bearer ${token}`'],
  ['URL without credentials', 'see https://example.test/path?x=1'],
];

describe('maskCodeSecrets', () => {
  it.each(masked)('masks a %s', (_name, input, expected) => {
    expect(maskCodeSecrets(input)).toBe(expected);
  });

  it.each(unchanged)('keeps a %s', (_name, input) => {
    expect(maskCodeSecrets(input)).toBe(input);
  });

  it.each([...masked.map(([, input]) => input), ...unchanged.map(([, input]) => input)])(
    'keeps the line count of %j, also with CRLF',
    (input) => {
      for (const text of [input, `${input.replaceAll('\n', '\r\n')}\r\nend\n`]) {
        expect(countLines(maskCodeSecrets(text))).toBe(countLines(text));
      }
    },
  );

  // The owner reply store fixtures. Unquoted values have the length and digit the code rules need.
  it('masks the credential fixtures of the owner reply store', () => {
    const value = 'sensitive0123456789';
    const text = [
      `Review https://alice:sensitive@host.test/path?access_token=${value}`,
      `Authorization: Bearer ${value}`,
      `Proxy-Authorization: Basic ${value}`,
      `API_KEY=${value} password="sensitive value" token: ${value}`,
      `key=${value},password="another sensitive value"`,
      '{"accessToken": "sensitive", "private_key": "sensitive"}',
      `x-api-key: ${value}`,
      'ghp_sensitive12345678901234567890 sk-proj-sensitive1234567890',
      'github_pat_sensitive1234567890 xoxb-sensitive123456789',
      'dco_sensitive1234567890 eyJabc123.sensitive.signature sk_live_sensitive42',
      `dck_${'S'.repeat(43)}`,
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'sensitive',
      '-----END OPENSSH PRIVATE KEY-----',
      'Next step: review results.',
    ].join('\n');

    const safe = maskCodeSecrets(text);

    expect(safe).not.toMatch(/sensitive|alice|PRIVATE KEY|dck_|S{43}/);
    expect(safe).toContain('host.test/path');
    expect(safe).toContain('Next step: review results.');
    expect(countLines(safe)).toBe(countLines(text));
  });

  it('masks an unclosed key header and its key material, not the rest of the file', () => {
    const text = [
      'const a = 1;',
      '-----BEGIN RSA PRIVATE KEY-----',
      'Proc-Type: 4,ENCRYPTED',
      'DEK-Info: AES-128-CBC,0123456789ABCDEF',
      '',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
      'q2JvZ4dY9x==',
      'const b = 2;',
      'export default b;',
    ].join('\n');

    expect(maskCodeSecrets(text).split('\n')).toEqual([
      'const a = 1;',
      ...Array(6).fill('[secret]'),
      'const b = 2;',
      'export default b;',
    ]);
  });

  it('masks a closed key that follows an unclosed header', () => {
    const text = ['-----BEGIN EC PRIVATE KEY-----', 'code();', key('EC ')].join('\n');

    expect(maskCodeSecrets(text).split('\n')).toEqual([
      '[secret]',
      'code();',
      ...Array(4).fill('[secret]'),
    ]);
  });
});

describe('countLines', () => {
  it.each([
    ['', 0],
    ['a', 1],
    ['a\n', 1],
    ['a\nb', 2],
    ['a\r\nb\r\n', 2],
    ['a\rb', 2],
  ])('counts %j as %i lines', (text, lines) => {
    expect(countLines(text)).toBe(lines);
  });
});
