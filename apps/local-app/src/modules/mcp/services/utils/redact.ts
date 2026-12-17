import { questionMetadata } from '../../tool-descriptors/question.metadata';

const questionTools = new Set(questionMetadata.map(({ name }) => name));

export function redactSessionId(sessionId: string | undefined): string {
  if (!sessionId) return '(none)';
  return sessionId.slice(0, 4) + '****';
}

export function redactParams(params: unknown): unknown {
  if (!params || typeof params !== 'object') return params;
  const obj = params as Record<string, unknown>;
  if ('sessionId' in obj && typeof obj.sessionId === 'string') {
    return { ...obj, sessionId: redactSessionId(obj.sessionId) };
  }
  return params;
}

// Even rejected requests can contain the original question in arguments or validation errors.
export function privateToolPayload(name: string): boolean {
  return questionTools.has(name.replace(/[.\-/]/g, '_'));
}
