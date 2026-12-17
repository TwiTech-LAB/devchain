import { enableOperatorMcpPublic, replaceOperatorMcpToken } from './operator-mcp';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

it.each([
  [
    { createOnly: true },
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"createOnly":true}',
    },
  ],
  [{ createOnly: false }, { method: 'POST' }],
  [undefined, { method: 'POST' }],
] as const)('sends the expected token request for %j', async (options, expectedInit) => {
  const result = { token: 'dco_fixture', tokenCreatedAt: '2026-01-01T00:00:00.000Z' };
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => result });
  global.fetch = fetchMock;

  await expect(replaceOperatorMcpToken(options)).resolves.toEqual(result);
  expect(fetchMock).toHaveBeenCalledWith('/api/operator-mcp/token', expectedInit);
});

// The fetch boundary verifies the home URL and both concurrency inputs without rendering settings.
it('sends the displayed settings to home and returns the one-time activation result', async () => {
  const request = {
    method: 'link',
    expectedStoppedAt: '2026-01-01T00:00:00Z',
    expectedPublicVersion: 'a'.repeat(64),
  } as const;
  const result = { config: { hasToken: true }, token: 'dco_fixture', linkId: 'dcl_fixture' };
  const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => result });
  global.fetch = fetchMock;

  await expect(enableOperatorMcpPublic(request)).resolves.toEqual(result);
  expect(fetchMock).toHaveBeenCalledWith('/api/operator-mcp/enable-public', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
});
