import { findMovedTextMarker } from '../mcp/services/utils/tool-result-text';
import { OperationError } from './operator-mcp.error';

export const OPERATOR_SECRET_MARKER = '[secret]';

const SECRET_KEYS = new Set([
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
]);
const URL_CREDENTIALS = /\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#<>"\x60\\]*@/gi;
const ARRAY_ITEM = Symbol('array item');
type PathSegment = string | typeof ARRAY_ITEM;

export function redactAndScrubOperatorResult(
  value: unknown,
  secretPaths: readonly string[] = [],
): unknown {
  return scrub(redactPaths(value, secretPaths.map(parsePath)));
}

export function assertSafeOperatorInput(
  args: unknown,
  secretPaths: readonly string[] = [],
  guidance: Readonly<Record<string, string>> = {},
): void {
  const moved = findMovedTextMarker(args);
  if (moved) {
    throw new OperationError(
      400,
      'VALIDATION_ERROR',
      `Send the full text from section «${moved.sectionPath}» instead of its marker.`,
      { path: moved.argumentPath },
    );
  }
  const markerPath = findSecretMarker(args);
  if (markerPath) {
    throw new OperationError(
      400,
      'VALIDATION_ERROR',
      'A secret placeholder cannot be used as input.',
      {
        path: markerPath,
      },
    );
  }

  if (!isRecord(args)) return;
  for (const path of secretPaths) {
    const segments = parsePath(path);
    if (hasValueAtPath(args.query, segments) || hasValueAtPath(args.body, segments)) {
      throw new OperationError(
        400,
        'SECRET_INPUT_REFUSED',
        guidance[path] ?? `A person must set "${path}" in the DevChain UI.`,
        { path },
      );
    }
  }
}

function parsePath(path: string): PathSegment[] {
  return path.split('.').flatMap((part) => {
    const match = /^([^.[\]]*)((?:\[\])*)$/.exec(part);
    if (!match || part.length === 0) throw new Error('Invalid operator secret path.');
    const [, property, arrays] = match;
    const segments: PathSegment[] = property ? [property] : [];
    for (let i = 0; i < arrays.length; i += 2) segments.push(ARRAY_ITEM);
    return segments;
  });
}

function hasValueAtPath(value: unknown, [segment, ...rest]: PathSegment[]): boolean {
  if (segment === undefined) return value !== undefined;
  if (segment === ARRAY_ITEM) {
    return Array.isArray(value) && value.some((item) => hasValueAtPath(item, rest));
  }
  return isRecord(value) && Object.hasOwn(value, segment) && hasValueAtPath(value[segment], rest);
}

function findSecretMarker(
  value: unknown,
  path: Array<string | number> = [],
): Array<string | number> | undefined {
  if (value === OPERATOR_SECRET_MARKER) return path;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findSecretMarker(item, [...path, index]);
      if (found) return found;
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const found = findSecretMarker(item, [...path, key]);
      if (found) return found;
    }
  }
  return undefined;
}

function redactPaths(value: unknown, paths: PathSegment[][]): unknown {
  if (paths.length === 0) return value;
  if (paths.some((path) => path.length === 0)) return maskValue(value);

  const childPaths = (segment: PathSegment) =>
    paths.filter(([first]) => first === segment).map((path) => path.slice(1));
  if (Array.isArray(value)) {
    const itemPaths = childPaths(ARRAY_ITEM);
    return value.map((item) => redactPaths(item, itemPaths));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, redactPaths(child, childPaths(key))]),
    );
  }
  return value;
}

function scrub(value: unknown): unknown {
  if (typeof value === 'string') return scrubUrlCredentials(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (!isRecord(value)) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (SECRET_KEYS.has(key) || key.endsWith('Ciphertext')) return [key, OPERATOR_SECRET_MARKER];
      if (key === 'env' && isRecord(child)) return [key, maskValue(child)];
      return [key, scrub(child)];
    }),
  );
}

function scrubUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS, (match, scheme: string) =>
    match.slice(scheme.length, -1) === OPERATOR_SECRET_MARKER ? match : scheme,
  );
}

function maskValue(value: unknown): unknown {
  return isRecord(value)
    ? Object.fromEntries(Object.keys(value).map((key) => [key, OPERATOR_SECRET_MARKER]))
    : OPERATOR_SECRET_MARKER;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
