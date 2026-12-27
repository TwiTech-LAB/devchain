import type { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import type { RefreshGateService } from '../../cloud/services/refresh-gate.service';

/** The relay waits this long for Identity. It never aborts a refresh of the login. */
const WAIT_MS = 10_000;
const MIN_LOGIN_MS = 60_000;
/** A slow Identity must not get more tries. The login class makes its own as well. */
const REFRESH_GAP_MS = 30_000;

function timeLimit(): AbortSignal {
  const limit = new AbortController();
  setTimeout(() => limit.abort(), WAIT_MS).unref?.();
  return limit.signal;
}

/** Resolves with undefined when the time is over. The work itself goes on. */
async function within<T>(work: Promise<T>, limit: AbortSignal): Promise<T | undefined> {
  if (limit.aborted) return undefined;
  let stop = () => {};
  const late = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    limit.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([work, late]).finally(() => limit.removeEventListener('abort', stop));
}

/** `endsAt`: when Identity lets the token end, by the clock of this PC. */
export interface RelayProof {
  token: string;
  endsAt: number;
}
type Send = (nonce: string, proof: RelayProof | undefined) => void;
interface PendingAnswer {
  nonce: string;
  send: Send;
}

/**
 * Gets relay tokens from Identity. The bridge makes a nonce for each new access and each
 * renewal, and only Identity can sign it. The account token goes to Identity only.
 */
export class RelayExchange {
  /** With its own way back: the tunnel can be a new one while an old exchange still runs. */
  private newest?: PendingAnswer;
  private running = false;
  private refreshedAt = -Infinity;
  /** Identity gave no token for the last question. */
  private failed = false;

  constructor(
    private readonly session: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
  ) {}

  /** The login can end during a handshake. Refresh it before the socket opens. */
  loginEndsWithin(ms = MIN_LOGIN_MS): boolean {
    return Date.parse(this.session.getStatus().expiresAt ?? '') - Date.now() < ms;
  }

  /** A login that ended on its own says the same: its renewal gets no answer. */
  get unanswered(): boolean {
    return this.failed || this.loginEndsWithin(0);
  }

  /** `failed`: the bridge says that Identity cannot confirm this PC. */
  report(failed: boolean): void {
    this.failed = failed;
  }

  async refreshLogin(limit = timeLimit()): Promise<void> {
    if (performance.now() - this.refreshedAt < REFRESH_GAP_MS) return;
    this.refreshedAt = performance.now();
    await within(this.refreshGate.attemptRefresh(), limit);
  }

  /**
   * One token for one nonce, or undefined. All its steps share one limit of time, because a
   * newer nonce can wait for the end. Only Identity can end the login.
   */
  async exchange(nonce: string): Promise<RelayProof | undefined> {
    const proof = await this.ask(nonce, timeLimit());
    this.failed = !proof;
    return proof;
  }

  private async ask(nonce: string, limit: AbortSignal): Promise<RelayProof | undefined> {
    if (this.loginEndsWithin(0)) await this.refreshLogin(limit);
    const login = this.session.getAccessToken();
    const answer = await this.request(nonce, limit);
    if (answer !== 401) return answer;
    await this.refreshLogin(limit);
    if (!this.session.getAccessToken() || this.session.getAccessToken() === login) return;
    const again = await this.request(nonce, limit);
    return again === 401 ? undefined : again;
  }

  /** One exchange at a time, always for the newest nonce of the open tunnel. */
  async answer(nonce: string, send: Send): Promise<void> {
    this.newest = { nonce, send };
    if (this.running) return;
    this.running = true;
    try {
      while (this.newest) {
        const current: PendingAnswer = this.newest;
        const proof = await this.exchange(current.nonce);
        if (this.newest === current) this.newest = undefined;
        current.send(current.nonce, proof);
      }
    } finally {
      this.running = false;
    }
  }

  private async request(nonce: string, limit: AbortSignal): Promise<RelayProof | 401 | undefined> {
    const token = this.session.getAccessToken();
    if (!token) return;
    const startedAt = Date.now();
    try {
      const { identityServiceUrl } = this.session.getStatus();
      const response = await fetch(`${identityServiceUrl}/auth/relay-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'tunnel', nonce }),
        signal: limit,
      });
      if (response.status === 401) return 401;
      if (response.status !== 200) return;
      const body = (await response.json()) as { relay_token?: unknown; expires_in?: unknown };
      if (typeof body.relay_token !== 'string') return;
      const seconds = typeof body.expires_in === 'number' ? body.expires_in : 0;
      return { token: body.relay_token, endsAt: startedAt + seconds * 1000 };
    } catch {
      return;
    }
  }
}
