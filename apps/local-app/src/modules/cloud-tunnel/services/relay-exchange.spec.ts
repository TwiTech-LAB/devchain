import type { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import type { RefreshGateService } from '../../cloud/services/refresh-gate.service';
import { RelayExchange } from './relay-exchange';

const LIFE_S = 900;

describe('RelayExchange', () => {
  let login: { token: string | null; endsInMs: number };
  let refresh: jest.Mock;
  let identity: jest.SpiedFunction<typeof fetch>;
  let relay: RelayExchange;

  const token = (relay_token = 'relay') =>
    new Response(JSON.stringify({ relay_token, expires_in: LIFE_S }));
  /** Identity that takes the request and never answers. Only the own limit ends it. */
  const hangs = (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) =>
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))),
    );

  beforeEach(() => {
    jest.useFakeTimers();
    login = { token: 'account', endsInMs: 900_000 };
    refresh = jest.fn(async () => {
      login = { token: 'account-2', endsInMs: 900_000 };
    });
    identity = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => token());
    relay = new RelayExchange(
      {
        getAccessToken: () => login.token,
        getStatus: () => ({
          connected: login.token !== null,
          identityServiceUrl: 'https://identity.invalid',
          expiresAt: new Date(Date.now() + login.endsInMs).toISOString(),
        }),
      } as unknown as CloudSessionManagerService,
      { attemptRefresh: refresh } as unknown as RefreshGateService,
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('gives up one exchange after 10 s, and answers the next nonce', async () => {
    identity.mockImplementationOnce(hangs);
    const send = jest.fn();
    void relay.answer('n1', send);
    const next = jest.fn();
    void relay.answer('n2', next);
    await jest.advanceTimersByTimeAsync(9_999);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledWith('n1', undefined);
    expect(next).toHaveBeenCalledWith('n2', expect.objectContaining({ token: 'relay' }));
    expect(relay.unanswered).toBe(false);
  });

  it('shares the 10 s between the first question, the login refresh and the second question', async () => {
    identity.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return new Response('{}', { status: 401 });
    });
    refresh.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      login = { token: 'account-2', endsInMs: 900_000 };
    });
    identity.mockImplementationOnce(hangs);
    const send = jest.fn();
    void relay.answer('n1', send);
    await jest.advanceTimersByTimeAsync(9_999);
    expect(identity).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledWith('n1', undefined);
  });

  it('tells when the token ends, by the clock of this PC and from the question on', async () => {
    const askedAt = Date.now();
    identity.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return token();
    });
    const proof = relay.exchange('n1');
    await jest.advanceTimersByTimeAsync(3_000);
    expect(await proof).toEqual({ token: 'relay', endsAt: askedAt + LIFE_S * 1000 });
  });

  it.each([
    ['no answer', () => Promise.reject(new Error('down'))],
    ['400', async () => new Response('{}', { status: 400 })],
    ['429', async () => new Response('{}', { status: 429 })],
    ['500', async () => new Response('{}', { status: 500 })],
    ['a page of a proxy', async () => new Response('<html>')],
    ['no token', async () => new Response('{}')],
  ])('gives no token and refreshes nothing after %s', async (_name, answer) => {
    identity.mockImplementation(answer);
    expect(await relay.exchange('n1')).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    expect(relay.unanswered).toBe(true);
    identity.mockImplementation(async () => token());
    await relay.exchange('n2');
    expect(relay.unanswered).toBe(false);
  });

  it('refreshes at most once in 30 s and never asks again with the same login', async () => {
    identity.mockImplementation(async () => new Response('{}', { status: 401 }));
    refresh.mockImplementation(async () => undefined);
    expect(await relay.exchange('n1')).toBeUndefined();
    expect(identity).toHaveBeenCalledTimes(1);
    await relay.exchange('n2');
    await jest.advanceTimersByTimeAsync(29_999);
    await relay.exchange('n3');
    expect(refresh).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await relay.exchange('n4');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('counts a login that ended as no answer of Identity', () => {
    expect(relay.unanswered).toBe(false);
    login.endsInMs = -1;
    expect(relay.unanswered).toBe(true);
  });
});
