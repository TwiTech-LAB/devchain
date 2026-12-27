import { AsyncLocalStorage } from 'node:async_hooks';

export const SCOPED_OPERATOR_PATH = '/api/host/operator/scoped';
export const SCOPED_OPERATOR_HEADER = 'x-devchain-scoped-operator';

interface TrustedOperatorRoute {
  remoteId: string;
  peerId: string;
  verify(supportsRoutineAnswers: boolean): object;
}

// Never derive the forwarding marker from a browser header or a request body.
export const trustedOperatorRoute = new AsyncLocalStorage<TrustedOperatorRoute>();
