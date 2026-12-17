import {
  base64UrlToBytes,
  bytesToBase64Url,
  fromX25519PrivateKey,
  generateX25519KeyPair,
  isOperatorLinkInstanceId,
  isOperatorRecord,
  isOperatorVmDirectory,
  normalizeHttpBaseUrl,
  OPERATOR_HELPER_PROFILE_DIRNAME,
  X25519_PUBLIC_KEY_BYTES,
  type E2eeKeyPair,
  type OperatorHelperOffer,
  type OperatorVmDirectory,
} from '@devchain/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const profileRoot = join(homedir(), OPERATOR_HELPER_PROFILE_DIRNAME);
const identityFilename = 'identity.json';
const unkeyedToolsFilename = 'tools.json';
const protocolVersionPattern = /^\d{4}-\d{2}-\d{2}$/;
const firstModernProtocolVersion = '2026-07-28';

type ToolsResult = Record<string, unknown> & { tools: unknown[] };
type DiscoveryResult = { resultType: 'complete'; supportedVersions: string[] };

export interface HelperProfile {
  directory: string;
  instanceId: string;
  bridgeUrl: string;
  homePublicKey: Uint8Array;
  keypair: E2eeKeyPair;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
  );
}

async function assertProfileDirectory(
  directory: string,
  unsafePermissions = 0o077,
): Promise<void> {
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.mode & unsafePermissions) !== 0)
  ) {
    throw new Error('The DevChain helper directory has unsafe permissions.');
  }
}

function profileDirectory(instanceId: string): string {
  if (!isOperatorLinkInstanceId(instanceId)) throw new Error('Invalid Home instance ID.');
  return join(profileRoot, instanceId);
}

function normalizeBridgeUrl(value: string): string {
  const url = normalizeHttpBaseUrl(value);
  if (url === null) throw new Error('Invalid DevChain bridge URL.');
  return url;
}

async function readIdentity(instanceId: string, directory: string): Promise<HelperProfile> {
  const filename = join(directory, identityFilename);
  const info = await lstat(filename);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('The DevChain helper identity file must be private.');
  }
  const stored = await readFile(filename, 'utf8');
  try {
    const data: unknown = JSON.parse(stored);
    if (
      !isOperatorRecord(data) ||
      data.v !== 1 ||
      data.instanceId !== instanceId ||
      typeof data.bridgeUrl !== 'string' ||
      typeof data.homePublicKey !== 'string' ||
      typeof data.privateKey !== 'string'
    ) {
      throw new Error('Invalid identity fields');
    }

    const homePublicKey = base64UrlToBytes(data.homePublicKey);
    if (homePublicKey.length !== X25519_PUBLIC_KEY_BYTES) throw new Error('Invalid Home key');
    return {
      directory,
      instanceId,
      bridgeUrl: normalizeBridgeUrl(data.bridgeUrl),
      homePublicKey,
      keypair: fromX25519PrivateKey(base64UrlToBytes(data.privateKey)),
    };
  } catch {
    throw new Error(
      'The DevChain helper identity file is invalid. Run setup again with a valid profile.',
    );
  }
}

async function writePrivateFile(
  directory: string,
  name: string,
  value: object,
  publish: (temporary: string, destination: string) => Promise<void>,
): Promise<void> {
  const temporary = join(directory, `.${name}.${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value), 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await publish(temporary, join(directory, name));
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
}

export async function enrollProfile(offer: OperatorHelperOffer): Promise<HelperProfile> {
  const { instanceId, homePublicKey } = offer;
  const bridgeUrl = normalizeBridgeUrl(offer.bridgeUrl);
  const directory = profileDirectory(instanceId);
  await mkdir(profileRoot, { recursive: true, mode: 0o700 });
  await assertProfileDirectory(profileRoot, 0o022);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertProfileDirectory(directory);

  let profile: HelperProfile;
  try {
    profile = await readIdentity(instanceId, directory);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const keypair = generateX25519KeyPair(randomBytes);
    // Publishing the completed file with link keeps concurrent readers from seeing a partial key.
    await writePrivateFile(
      directory,
      identityFilename,
      {
        v: 1,
        instanceId,
        bridgeUrl,
        homePublicKey,
        privateKey: bytesToBase64Url(keypair.privateKey),
      },
      async (temporary, destination) => {
        await link(temporary, destination).catch((error: unknown) => {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
            throw error;
        });
      },
    );
    profile = await readIdentity(instanceId, directory);
  }

  if (
    profile.bridgeUrl !== bridgeUrl ||
    bytesToBase64Url(profile.homePublicKey) !== homePublicKey
  ) {
    throw new Error('This setup offer does not match the stored Home identity.');
  }
  return profile;
}

export async function loadProfile(selection?: string): Promise<HelperProfile> {
  try {
    await assertProfileDirectory(profileRoot, 0o022);
    if (selection === undefined) {
      const directories = await readdir(profileRoot, { withFileTypes: true });
      const [profile, ...others] = directories.filter(
        (entry) => entry.isDirectory() && isOperatorLinkInstanceId(entry.name),
      );
      if (!profile) throw new Error('No DevChain helper profile found. Run enroll first.');
      if (others.length)
        throw new Error('Choose a Home instance with --instance <instanceId>.');
      selection = profile.name;
    }
    const directory = profileDirectory(selection);
    await assertProfileDirectory(directory);
    return await readIdentity(selection, directory);
  } catch (error) {
    if (isMissing(error))
      throw new Error('No DevChain helper profile found. Run enroll first.');
    throw error;
  }
}

export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function directoryFilename(version: number): string {
  return `directory-${version}.json`;
}

async function directoryVersions(profile: HelperProfile): Promise<number[]> {
  const files = await readdir(profile.directory);
  return files
    .map((name) => Number(/^directory-(0|[1-9]\d*)\.json$/.exec(name)?.[1]))
    .filter(isNonNegativeSafeInteger)
    .sort((a, b) => b - a);
}

export async function readVmDirectory(
  profile: HelperProfile,
): Promise<OperatorVmDirectory | null> {
  for (;;) {
    const [version] = await directoryVersions(profile);
    if (version === undefined) return null;
    try {
      const data: unknown = JSON.parse(
        await readFile(join(profile.directory, directoryFilename(version)), 'utf8'),
      );
      if (!isOperatorVmDirectory(data) || data.dirVersion !== version) {
        throw new Error('Invalid cached DevChain VM directory.');
      }
      return data;
    } catch (error) {
      // Another helper can publish a newer version and remove this file after the listing.
      if (!isMissing(error)) throw error;
    }
  }
}

export class OlderVmDirectoryError extends Error {
  constructor() {
    super('DevChain sent an older VM directory version.');
  }
}

export async function saveVmDirectory(
  profile: HelperProfile,
  directory: OperatorVmDirectory,
): Promise<void> {
  const { dirVersion } = directory;
  const [previous] = await directoryVersions(profile);
  if (previous !== undefined && dirVersion < previous) throw new OlderVmDirectoryError();
  if (dirVersion === previous) return;

  // Distinct version files let concurrent publishers race without replacing a newer directory.
  await writePrivateFile(profile.directory, directoryFilename(dirVersion), directory, rename);
  const [latest, ...older] = await directoryVersions(profile);
  await Promise.all(
    older.map((version) =>
      unlink(join(profile.directory, directoryFilename(version))).catch(() => undefined),
    ),
  );
  if (latest !== undefined && latest > dirVersion) throw new OlderVmDirectoryError();
}

export function isModernProtocolVersion(version: string): boolean {
  return protocolVersionPattern.test(version) && version >= firstModernProtocolVersion;
}

function cacheFilename(kind: 'tools' | 'discovery', version: string): string | null {
  return protocolVersionPattern.test(version) ? `${kind}-${version}.json` : null;
}

function isToolsResult(value: unknown, version: string): value is ToolsResult {
  return (
    isOperatorRecord(value) &&
    Array.isArray(value.tools) &&
    (isModernProtocolVersion(version)
      ? value.resultType === 'complete'
      : !('resultType' in value))
  );
}

function isDiscoveryResult(value: unknown): value is DiscoveryResult {
  return (
    isOperatorRecord(value) &&
    value.resultType === 'complete' &&
    Array.isArray(value.supportedVersions) &&
    value.supportedVersions.every((version: unknown) => typeof version === 'string')
  );
}

export async function saveTools(
  profile: HelperProfile,
  version: string,
  result: unknown,
): Promise<void> {
  const filename = cacheFilename('tools', version);
  if (filename && isToolsResult(result, version)) {
    await writePrivateFile(profile.directory, filename, result, rename);
  }
}

export async function saveDiscovery(
  profile: HelperProfile,
  version: string,
  result: unknown,
): Promise<void> {
  const filename = cacheFilename('discovery', version);
  if (filename && isDiscoveryResult(result)) {
    await writePrivateFile(profile.directory, filename, result, rename);
  }
}

async function readCachedResult<T>(
  profile: HelperProfile,
  filename: string,
  isResult: (value: unknown) => value is T,
): Promise<T | null> {
  try {
    const value: unknown = JSON.parse(
      await readFile(join(profile.directory, filename), 'utf8'),
    );
    return isResult(value) ? value : null;
  } catch {
    return null;
  }
}

export async function readTools(
  profile: HelperProfile,
  version: string,
): Promise<ToolsResult | null> {
  const filename = cacheFilename('tools', version);
  if (!filename) return null;
  const matchesVersion = (value: unknown): value is ToolsResult =>
    isToolsResult(value, version);
  const cached = await readCachedResult(profile, filename, matchesVersion);
  if (cached || isModernProtocolVersion(version)) return cached;
  return readCachedResult(profile, unkeyedToolsFilename, matchesVersion);
}

export async function readDiscovery(
  profile: HelperProfile,
  version: string,
): Promise<DiscoveryResult | null> {
  const filename = cacheFilename('discovery', version);
  return filename ? readCachedResult(profile, filename, isDiscoveryResult) : null;
}
