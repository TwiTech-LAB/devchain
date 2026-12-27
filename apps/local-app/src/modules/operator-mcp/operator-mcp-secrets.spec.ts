import { formatOperatorResult, OPERATOR_RESULT_PART_BYTES } from './operator-mcp-results';
import {
  assertSafeOperatorInput,
  OPERATOR_SECRET_MARKER as marker,
  redactAndScrubOperatorResult,
} from './operator-mcp-secrets';

describe('operator result secrets', () => {
  it.each([
    ['note', { note: 'fixture-only', id: 1 }, { note: marker, id: 1 }],
    ['settings.note', { settings: { note: false, id: 1 } }, { settings: { note: marker, id: 1 } }],
    [
      'items[].note',
      { items: [{ note: 'fixture-only' }, { id: 1 }, null] },
      { items: [{ note: marker }, { id: 1 }, null] },
    ],
    ['[].note', [{ note: null }, { id: 1 }], [{ note: marker }, { id: 1 }]],
    [
      'profiles[].providerConfigs[].options',
      { profiles: [{ providerConfigs: [{ options: { first: 3, second: { id: 1 } } }] }] },
      { profiles: [{ providerConfigs: [{ options: { first: marker, second: marker } }] }] },
    ],
    ['items', { items: ['fixture-only', false] }, { items: marker }],
  ])('redacts the declared path %s', (path, body, expected) => {
    const original = JSON.stringify(body);
    expect(redactAndScrubOperatorResult(body, [path])).toEqual(expected);
    expect(JSON.stringify(body)).toBe(original);
  });

  it.each([
    'recoveryCode',
    'pairingSecret',
    'pollToken',
    'runtimeToken',
    'accessToken',
    'refreshToken',
    'apiKey',
    'tokenSecret',
    'connectionString',
    'password',
    'passphrase',
    'sudoPassword',
    'privateKey',
    'claudeLaunchSettingsJson',
    'registryUrl',
    'contentBase64',
    'sessionCiphertext',
  ])('scrubs %s anywhere in the result', (key) => {
    expect(redactAndScrubOperatorResult({ items: [{ [key]: 'fixture-only' }] })).toEqual({
      items: [{ [key]: marker }],
    });
  });

  it('keeps env names and preserves unrelated fields', () => {
    expect(
      redactAndScrubOperatorResult({
        env: { FIRST: 'fixture-only', SECOND: null },
        providerUsage: { tokenCheckMinutes: 5 },
        apiKeyName: 'name',
        ciphertext: 'status',
        items: [{ env: 'environment name' }],
      }),
    ).toEqual({
      env: { FIRST: marker, SECOND: marker },
      providerUsage: { tokenCheckMinutes: 5 },
      apiKeyName: 'name',
      ciphertext: 'status',
      items: [{ env: 'environment name' }],
    });
  });

  it('removes URL credentials inside strings and keeps the remaining URL', () => {
    const body = [
      'Open https://someone:fixture-only@example.test/path?q=a@example.test.',
      'Try ssh://someone@example.test or git+ssh://someone:p%40ss@[::1]:22/repos.',
      'Send to user@example.test or use https://example.test/a@b.',
      { registry: { url: 'https://reader:fixture-only@registry.example.test/templates' } },
      { remoteUrl: 'https://git:fixture-only@repo.example.test/project.git' },
      'Masked ssh://[secret]@example.test/repo stays.',
      'https://[secret]:fixture-only@example.test',
      'https://[secret]@someone:fixture-only@example.test',
    ];
    expect(redactAndScrubOperatorResult(body)).toEqual([
      'Open https://example.test/path?q=a@example.test.',
      'Try ssh://example.test or git+ssh://[::1]:22/repos.',
      body[2],
      { registry: { url: 'https://registry.example.test/templates' } },
      { remoteUrl: 'https://repo.example.test/project.git' },
      body[5],
      'https://example.test',
      'https://example.test',
    ]);
  });

  it.each([undefined, { status: 409, includeBody: true }])(
    'redacts before moved-text formatting with error options %j',
    (error) => {
      const body = {
        note: 'fixture-only'.repeat(OPERATOR_RESULT_PART_BYTES),
        details: { endpoint: 'https://someone:fixture-only@example.test' },
      };
      const result = formatOperatorResult(body, {
        secretPaths: ['note'],
        error,
      });
      expect(result.isError).toBe(error ? true : undefined);
      expect(result.content).toHaveLength(1);
      const content = result.content[0];
      expect(content.type).toBe('text');
      if (content.type !== 'text') throw new Error('Expected an operator text result');
      expect(JSON.parse(content.text)).toEqual({
        note: marker,
        ...(error
          ? { status: 409, code: 'HTTP_ERROR', message: 'The operation returned HTTP 409.' }
          : {}),
        details: { endpoint: 'https://example.test' },
      });
    },
  );
});

describe('operator input secret guard', () => {
  it.each([
    [{ body: { settings: [{ note: null }] } }, 'settings[].note'],
    [{ query: { note: '' } }, 'note'],
    [{ body: { settings: { note: false } } }, 'settings.note'],
  ])('refuses a value at %j matching the declared path %s', (args, path) => {
    expect(() => assertSafeOperatorInput(args, [path])).toThrow(
      expect.objectContaining({ code: 'SECRET_INPUT_REFUSED', details: { path } }),
    );
  });

  it('answers with the declared guidance for a path, and with the UI by default', () => {
    const args = { body: { note: 'value', other: 'value' } };
    const guidance = { note: 'Set "note" with the settings route.' };
    expect(() => assertSafeOperatorInput(args, ['note'], guidance)).toThrow(
      expect.objectContaining({ code: 'SECRET_INPUT_REFUSED', message: guidance.note }),
    );
    expect(() => assertSafeOperatorInput(args, ['other'], guidance)).toThrow(
      expect.objectContaining({ message: 'A person must set "other" in the DevChain UI.' }),
    );
  });

  it('allows missing fields and strings containing the marker as part of longer text', () => {
    expect(() =>
      assertSafeOperatorInput({ body: { settings: [{ text: 'Saw ' + marker }] } }, [
        'settings[].note',
      ]),
    ).not.toThrow();
  });

  it('refuses an exact marker inside an array', () => {
    expect(() => assertSafeOperatorInput({ body: { items: [marker] } })).toThrow(
      expect.objectContaining({
        code: 'VALIDATION_ERROR',
        details: { path: ['body', 'items', 0] },
      }),
    );
  });
});
