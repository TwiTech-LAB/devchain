import { HttpException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { CloudSessionManagerService } from './cloud-session-manager.service';
import type { RefreshGateService } from './refresh-gate.service';

const SERVICE_URLS = {
  identity: { variable: 'IDENTITY_SERVICE_URL', fallback: 'https://auth.devchain.cc' },
  notifications: { variable: 'NOTIFICATIONS_SERVICE_URL', fallback: 'https://notify.devchain.cc' },
} as const;

export type CloudService = keyof typeof SERVICE_URLS;

/** An empty variable falls back like an unset one, as the egress queue and the session manager do. */
export function cloudServiceUrl(service: CloudService): string {
  const { variable, fallback } = SERVICE_URLS[service];
  return process.env[variable] || fallback;
}

export interface CloudUpstreamRequest {
  service: CloudService;
  method: string;
  path: string;
  /** Sent as JSON when present. */
  body?: unknown;
  /** False: the caller does not use the response body, so it is not parsed. */
  readBody?: boolean;
}

/**
 * Sends a request to a DevChain cloud service with the session's access token. On a 401 it
 * refreshes the token once and sends the request again. A refresh that fails only for now
 * answers 503, so the caller can try again; only a permanent failure answers 401.
 */
export async function callCloudUpstream(
  session: Pick<CloudSessionManagerService, 'getAccessToken'>,
  refreshGate: Pick<RefreshGateService, 'attemptRefresh'>,
  request: CloudUpstreamRequest,
): Promise<unknown> {
  const token = session.getAccessToken();
  if (!token) throw new UnauthorizedException('No access token');

  const url = `${cloudServiceUrl(request.service)}${request.path}`;
  const hasBody = request.body !== undefined;
  const send = (accessToken: string) =>
    fetch(url, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
    });

  let res = await send(token);
  if (res.status === 401) {
    const outcome = await refreshGate.attemptRefresh();
    if (outcome === 'transient_failure') {
      throw new ServiceUnavailableException('Cloud session refresh failed for now. Try again.');
    }
    if (outcome !== 'success') throw new UnauthorizedException('Cloud session expired');
    const refreshed = session.getAccessToken();
    if (!refreshed) throw new UnauthorizedException('Refresh succeeded but no token');
    res = await send(refreshed);
  }

  if (!res.ok) throw new HttpException(await safeText(res), res.status);
  if (request.readBody === false || res.status === 204) return null;
  return res.json();
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}
