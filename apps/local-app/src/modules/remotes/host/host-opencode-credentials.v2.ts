import { opencodeV2CommandArgs } from '../../providers/adapters/provider-cli-policy';
import {
  DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX,
  toOpencodeV2Credential,
  type OpencodeV2ExportItem,
} from '../../provider-auth/opencode-credentials';
import {
  opencodeIntegrationId,
  type WaitingOpencodeAuthFile,
} from '../../provider-auth/opencode-credential-family.v2';

/** Runs `opencode <args>` (stdin from `input`, else /dev/null); `ok` is a zero exit. */
export type OpencodeCliRunner = (
  args: string[],
  input?: string,
) => Promise<{ ok: boolean; stdout: string; output: string }>;

async function runOrThrow(run: OpencodeCliRunner, args: string[], input?: string): Promise<string> {
  const argv = opencodeV2CommandArgs(args);
  const result = await run(argv, input);
  if (!result.ok) {
    throw new Error(`opencode ${argv.join(' ')} failed: ${result.output.trim().slice(-500)}`);
  }
  return result.stdout;
}

/** On an OpenCode 1 DB, the first OpenCode 2 command also runs its one-time import. */
export async function exportOpencodeCredentialsV2(
  run: OpencodeCliRunner,
): Promise<OpencodeV2ExportItem[]> {
  const parsed: unknown = JSON.parse(await runOrThrow(run, ['auth', 'export']));
  if (!Array.isArray(parsed)) throw new Error('opencode auth export did not print a JSON array');
  return parsed as OpencodeV2ExportItem[];
}

/**
 * Logs out a copy that OpenCode 2 made itself. False when OpenCode refuses, because it does not
 * know the provider here: then the copy stays, as a login of the user.
 */
export async function logoutOpencodeCopyV2(
  run: OpencodeCliRunner,
  integrationID: string,
  id: string,
): Promise<boolean> {
  try {
    await runOrThrow(run, ['auth', 'logout', integrationID, id]);
    return true;
  } catch (error) {
    if (String(error).includes('Integration not found')) return false;
    throw error;
  }
}

/**
 * Replaces DevChain's OpenCode 2 credentials, and OpenCode's own copies of the same logins, with
 * the logins of the waiting `auth.json`. Credentials that the user made in OpenCode 2 stay. A
 * delivered login becomes the active one of its provider.
 */
export async function replaceOpencodeCredentialsV2(
  run: OpencodeCliRunner,
  credentials: OpencodeV2ExportItem[],
  { entries, copies }: WaitingOpencodeAuthFile,
): Promise<string[]> {
  // The first step, so that an entry that cannot be imported stops this before a logout.
  const items = new Map(
    Object.entries(entries).map(([providerId, entry]) => {
      const integrationID = opencodeIntegrationId(providerId);
      return [
        integrationID,
        {
          id: `${DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX}${integrationID}`,
          integrationID,
          label: 'DevChain',
          active: true,
          value: toOpencodeV2Credential(providerId, entry),
        },
      ];
    }),
  );
  const withOwnLogin = new Set<string>();
  for (const { id, integrationID, active } of credentials) {
    if (id.startsWith(DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX)) {
      await runOrThrow(run, ['auth', 'logout', integrationID, id]);
    } else if (!copies.some((copy) => copy.id === id)) {
      withOwnLogin.add(integrationID);
    } else if (await logoutOpencodeCopyV2(run, integrationID, id)) {
      const item = items.get(integrationID);
      // Not active: the user chose another login of this provider.
      if (item) item.active = active;
    } else {
      items.delete(integrationID);
    }
  }
  if (items.size === 0) return [];
  await runOrThrow(run, ['auth', 'import'], JSON.stringify([...items.values()]));
  // The import leaves a login inactive when its provider already has one.
  for (const { id, integrationID, active } of items.values()) {
    if (active && withOwnLogin.has(integrationID)) {
      await runOrThrow(run, ['auth', 'switch', integrationID, id]);
    }
  }
  return [...items.keys()];
}

/** Logs out the credentials DevChain imported; the user's own stay. Returns their providers. */
export async function logoutDevchainOpencodeCredentialsV2(
  run: OpencodeCliRunner,
): Promise<string[]> {
  const removed: string[] = [];
  for (const credential of await exportOpencodeCredentialsV2(run)) {
    if (!credential.id.startsWith(DEVCHAIN_OPENCODE_CREDENTIAL_ID_PREFIX)) continue;
    await runOrThrow(run, ['auth', 'logout', credential.integrationID, credential.id]);
    removed.push(credential.integrationID);
  }
  return removed;
}
