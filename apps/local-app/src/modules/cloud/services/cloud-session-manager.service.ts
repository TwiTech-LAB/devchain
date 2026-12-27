import { Injectable, OnModuleInit, OnModuleDestroy, Inject } from '@nestjs/common';
import * as jose from 'jose';
import { createLogger } from '../../../common/logging/logger';
import { EncryptedTokenStoreService } from './encrypted-token-store.service';
import { EventsService } from '../../events/services/events.service';
import {
  REALTIME_BROADCASTER,
  type RealtimeBroadcaster,
} from '../../realtime/ports/realtime-broadcaster.port';
import type { CloudTokens, CloudConnectionStatus } from '../types';

const logger = createLogger('CloudSessionManager');

const DEFAULT_REFRESH_BUFFER_MS = 60_000;
const REFRESH_RETRY_DELAY_MS = 30_000;
const REFRESH_RETRY_SPREAD_MS = 15_000;
// An aborted refresh can already have used up its token, so a slow Identity gets time. But
// the next try must start less than 60 s after this one.
const REFRESH_TIMEOUT_MS = 50_000;
const IDENTITY_SERVICE_URL = process.env.IDENTITY_SERVICE_URL || 'https://auth.devchain.cc';

export type UnsignedEnrollmentReason = 'missing' | 'invalid' | 'unverifiable';

export type E2eeEnrollmentVerification =
  | { enrollment: 'signed' }
  | { enrollment: 'unsigned'; reason: UnsignedEnrollmentReason };

/** The JWKS could not be fetched, so the attestation cannot be judged either way. */
class JwksUnavailableError extends Error {}

@Injectable()
export class CloudSessionManagerService implements OnModuleInit, OnModuleDestroy {
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** The refresh of the present login. A new login never joins an old one. */
  private refreshing: Promise<void> | null = null;
  private currentTokens: CloudTokens | null = null;
  private jwksCache: { keys: jose.JSONWebKeySet; expiresAt: number } | null = null;
  private jwksInFlight: Promise<jose.JSONWebKeySet> | null = null;
  private jwksAttemptAt: number | null = null;

  constructor(
    private readonly tokenStore: EncryptedTokenStoreService,
    private readonly eventsService: EventsService,
    @Inject(REALTIME_BROADCASTER)
    private readonly broadcaster: RealtimeBroadcaster,
  ) {}

  async onModuleInit(): Promise<void> {
    const tokens = this.tokenStore.retrieve();
    if (tokens) {
      const expiresAtMs = new Date(tokens.expiresAt).getTime();
      if (expiresAtMs > Date.now()) {
        this.currentTokens = tokens;
        this.scheduleRefresh();
        logger.info({ userId: tokens.userId }, 'Restored cloud session from encrypted store');
      } else {
        // Access token expired — try refreshing
        this.currentTokens = tokens;
        try {
          await this.refreshAccessToken();
        } catch {
          logger.warn('Stored cloud tokens expired and refresh failed transiently — will retry');
        }
      }
    }
  }

  onModuleDestroy(): void {
    this.clearRefreshTimer();
  }

  async storeTokens(accessToken: string, refreshToken: string): Promise<CloudTokens> {
    const payload = await this.validateAccessToken(accessToken);

    const tokens: CloudTokens = {
      accessToken,
      refreshToken,
      userId: payload.sub,
      email: (payload as Record<string, unknown>).email as string | undefined,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };

    this.tokenStore.store(tokens);
    this.currentTokens = tokens;
    this.refreshing = null;
    this.scheduleRefresh();

    // Once tokens are persisted and the session is set, the connection is
    // established. Notification + broadcast are best-effort: a failure in one
    // must not skip the other, and neither must surface as an auth failure.
    try {
      await this.eventsService.publish('session.cloud_connected', {
        userId: tokens.userId,
      });
    } catch (err) {
      logger.warn({ err }, 'Failed to publish session.cloud_connected event');
    }

    try {
      this.broadcaster.broadcastEvent('cloud', 'connected', {
        userId: tokens.userId,
        email: tokens.email,
      });
    } catch (err) {
      logger.warn({ err }, 'Failed to broadcast cloud connected event');
    }

    logger.info({ userId: tokens.userId }, 'Cloud session established');
    return tokens;
  }

  getStatus(): CloudConnectionStatus {
    if (!this.currentTokens) {
      return { connected: false, identityServiceUrl: IDENTITY_SERVICE_URL };
    }

    return {
      connected: true,
      userId: this.currentTokens.userId,
      email: this.currentTokens.email,
      expiresAt: this.currentTokens.expiresAt,
      identityServiceUrl: IDENTITY_SERVICE_URL,
    };
  }

  getAccessToken(): string | null {
    return this.currentTokens?.accessToken ?? null;
  }

  async verifyE2eeEnrollment(
    attestation: string | undefined,
    deviceKid: string,
  ): Promise<E2eeEnrollmentVerification> {
    if (attestation === undefined) return this.unsignedEnrollment('missing');
    const userId = this.getStatus().userId;
    if (!userId) return this.unsignedEnrollment('unverifiable');

    let payload: jose.JWTPayload;
    try {
      payload = await this.verifyEnrollmentToken(attestation);
    } catch (error) {
      return this.unsignedEnrollment(
        error instanceof JwksUnavailableError ? 'unverifiable' : 'invalid',
      );
    }

    // The account can change while JWKS retrieval or signature verification is in flight.
    if (this.getStatus().userId !== userId) return this.unsignedEnrollment('unverifiable');
    if (
      payload.type !== 'e2ee_enrollment' ||
      payload.sub !== userId ||
      payload.e2ee_kid !== deviceKid
    ) {
      return this.unsignedEnrollment('invalid');
    }
    return { enrollment: 'signed' };
  }

  /** Verifies with the cached JWKS, refetching once when the signing kid is unknown. */
  private async verifyEnrollmentToken(attestation: string): Promise<jose.JWTPayload> {
    const verify = async (forceRefresh: boolean) => {
      const keys = await this.getJwks(forceRefresh).catch(() => {
        throw new JwksUnavailableError();
      });
      const { payload } = await jose.jwtVerify(attestation, jose.createLocalJWKSet(keys), {
        algorithms: ['RS256'],
        issuer: 'devchain-identity',
        audience: 'devchain-e2ee-enrollment',
        requiredClaims: ['exp'],
        clockTolerance: 60,
      });
      return payload;
    };
    try {
      return await verify(false);
    } catch (error) {
      if (!(error instanceof jose.errors.JWKSNoMatchingKey)) throw error;
      return verify(true);
    }
  }

  private unsignedEnrollment(reason: UnsignedEnrollmentReason): E2eeEnrollmentVerification {
    logger.warn({ reason }, 'E2EE enrollment attestation could not be verified');
    return { enrollment: 'unsigned', reason };
  }

  async disconnect(): Promise<void> {
    const userId = this.currentTokens?.userId ?? null;
    this.clearRefreshTimer();
    this.currentTokens = null;
    this.tokenStore.clear();

    await this.eventsService.publish('session.cloud_disconnected', {
      userId,
    });

    this.broadcaster.broadcastEvent('cloud', 'disconnected', { userId });

    logger.info({ userId }, 'Cloud session disconnected');
  }

  /**
   * One refresh at a time for one login, and every caller joins it. A second one would send
   * the same refresh token again, perhaps after Identity stops accepting it twice.
   */
  refreshAccessToken(): Promise<void> {
    if (!this.refreshing) {
      const work = this.refreshOnce().finally(() => {
        if (this.refreshing === work) this.refreshing = null;
      });
      this.refreshing = work;
    }
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    if (!this.currentTokens) {
      return;
    }

    let tokens = this.currentTokens;
    const { refreshToken } = tokens;
    const startedAt = performance.now();

    try {
      const response = await fetch(`${IDENTITY_SERVICE_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        const errorCode = body.error as string | undefined;

        if (response.status === 401 || errorCode === 'invalid_refresh_token') {
          // The answer is about the login that asked. The user can have signed in again.
          if (this.currentTokens !== tokens) return;
          logger.warn('Refresh token invalid/revoked — disconnecting');
          await this.handleRefreshFailure();
          return;
        }

        throw new Error(`Refresh failed: ${response.status} ${JSON.stringify(body)}`);
      }

      const body = (await response.json()) as {
        access_token: string;
        refresh_token: string;
      };

      if (this.currentTokens !== tokens) return;
      if (!body.refresh_token) throw new Error('Refresh answer has no refresh token');

      // Identity has used up the old token now. Keep the new one before any other step
      // can fail, or the next refresh sends the old token and Identity ends the session.
      this.currentTokens = tokens = { ...tokens, refreshToken: body.refresh_token };
      this.tokenStore.store(tokens);

      const payload = await this.validateAccessToken(body.access_token);
      if (this.currentTokens !== tokens) return;

      this.currentTokens = tokens = {
        ...tokens,
        accessToken: body.access_token,
        expiresAt: new Date(payload.exp * 1000).toISOString(),
      };

      this.tokenStore.store(tokens);
      this.scheduleRefresh();

      logger.debug({ userId: tokens.userId }, 'Access token refreshed');
    } catch (error) {
      if (this.currentTokens !== tokens) return;

      logger.error({ error }, 'Token refresh transient error');
      this.scheduleRefreshRetry(startedAt);
      throw error;
    }
  }

  private async validateAccessToken(
    token: string,
  ): Promise<jose.JWTPayload & { sub: string; exp: number }> {
    const jwks = await this.getJwks();
    const keyStore = jose.createLocalJWKSet(jwks);

    const { payload } = await jose.jwtVerify(token, keyStore, {
      clockTolerance: 60,
    });

    if (!payload.sub || !payload.exp) {
      throw new Error('Invalid JWT payload: missing sub or exp');
    }

    return payload as jose.JWTPayload & { sub: string; exp: number };
  }

  private async getJwks(forceRefresh = false): Promise<jose.JSONWebKeySet> {
    const now = Date.now();
    if (!forceRefresh && this.jwksCache && this.jwksCache.expiresAt > now) {
      return this.jwksCache.keys;
    }

    if (this.jwksInFlight) {
      return this.jwksInFlight;
    }

    if (this.jwksAttemptAt !== null && now - this.jwksAttemptAt < 30_000) {
      if (this.jwksCache) return this.jwksCache.keys;
      throw new Error('JWKS fetch cooling down');
    }

    this.jwksAttemptAt = now;
    this.jwksInFlight = (async () => {
      const response = await fetch(`${IDENTITY_SERVICE_URL}/.well-known/jwks.json`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        throw new Error(`JWKS fetch failed: ${response.status}`);
      }

      const keys = (await response.json()) as jose.JSONWebKeySet;
      this.jwksCache = { keys, expiresAt: Date.now() + 600_000 };
      return keys;
    })().finally(() => {
      this.jwksInFlight = null;
    });
    return this.jwksInFlight;
  }

  private scheduleRefresh(): void {
    this.clearRefreshTimer();

    if (!this.currentTokens) return;

    const expiresAtMs = new Date(this.currentTokens.expiresAt).getTime();
    const refreshAtMs = expiresAtMs - DEFAULT_REFRESH_BUFFER_MS;
    const delayMs = Math.max(refreshAtMs - Date.now(), 1000);

    this.refreshTimer = setTimeout(() => {
      this.refreshAccessToken().catch((error) => {
        logger.error({ error }, 'Scheduled refresh failed');
      });
    }, delayMs);

    logger.debug({ delayMs, expiresAt: this.currentTokens.expiresAt }, 'Scheduled token refresh');
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * 30 to 45 s after the start of the last try. Identity accepts a used refresh token again
   * for 60 s only, and it can have used up this one although no answer arrived.
   */
  private scheduleRefreshRetry(startedAt: number): void {
    this.clearRefreshTimer();

    if (!this.currentTokens) return;

    const spread = Math.random() * REFRESH_RETRY_SPREAD_MS;
    const next = startedAt + REFRESH_RETRY_DELAY_MS + spread;
    const delayMs = Math.max(0, next - performance.now());
    this.refreshTimer = setTimeout(() => {
      this.refreshAccessToken().catch((error) => {
        logger.error({ error }, 'Scheduled refresh retry failed');
      });
    }, delayMs);

    logger.debug({ delayMs }, 'Scheduled token refresh retry');
  }

  private async handleRefreshFailure(): Promise<void> {
    this.clearRefreshTimer();
    const userId = this.currentTokens?.userId ?? null;
    this.currentTokens = null;
    this.tokenStore.clear();

    await this.eventsService.publish('session.cloud_disconnected', {
      userId,
    });

    this.broadcaster.broadcastEvent('cloud', 'disconnected', {
      userId,
      reason: 'refresh_failed',
    });

    logger.info({ userId }, 'Cloud session disconnected due to refresh failure');
  }
}
