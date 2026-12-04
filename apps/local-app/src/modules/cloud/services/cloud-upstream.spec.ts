import { ServiceUnavailableException } from '@nestjs/common';
import { callCloudUpstream, cloudServiceUrl } from './cloud-upstream';
import type { RefreshOutcome } from './refresh-gate.service';

function response(status: number, body: unknown = {}): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(JSON.stringify(body)),
  } as unknown as Response;
}

describe('callCloudUpstream', () => {
  const session = { getAccessToken: jest.fn(() => 'token') };
  const refreshGate = { attemptRefresh: jest.fn<Promise<RefreshOutcome>, []>() };
  let fetchSpy: jest.SpyInstance;
  const saved = {
    identity: process.env.IDENTITY_SERVICE_URL,
    notifications: process.env.NOTIFICATIONS_SERVICE_URL,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    for (const [key, value] of [
      ['IDENTITY_SERVICE_URL', saved.identity],
      ['NOTIFICATIONS_SERVICE_URL', saved.notifications],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('answers a retryable 503, not 401, when the token refresh fails only for now', async () => {
    fetchSpy.mockResolvedValue(response(401));
    refreshGate.attemptRefresh.mockResolvedValue('transient_failure');

    const call = callCloudUpstream(session, refreshGate, {
      service: 'notifications',
      method: 'GET',
      path: '/api/v1/devices',
    });

    await expect(call).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['identity', 'IDENTITY_SERVICE_URL', 'https://auth.devchain.cc'],
    ['notifications', 'NOTIFICATIONS_SERVICE_URL', 'https://notify.devchain.cc'],
  ] as const)('uses the %s default URL when its variable is empty', (service, variable, url) => {
    process.env[variable] = '';

    expect(cloudServiceUrl(service)).toBe(url);
  });

  it('does not parse the response body when the caller does not read it', async () => {
    const ok = response(200);
    fetchSpy.mockResolvedValue(ok);

    await expect(
      callCloudUpstream(session, refreshGate, {
        service: 'notifications',
        method: 'POST',
        path: '/api/v1/activity/projects/p1/touch',
        readBody: false,
      }),
    ).resolves.toBeNull();
    expect(ok.json).not.toHaveBeenCalled();
  });
});
