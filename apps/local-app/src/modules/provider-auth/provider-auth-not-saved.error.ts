import { AppError } from '../../common/errors/error-types';
import { PROVIDER_AUTH_ADAPTERS } from './provider-auth-adapters';
import type { UnsavedLogin } from './provider-auth.dto';
import type { KeptLogin } from './vm-logins';

/** A VM row holds more than one login of a provider that keeps its login in one file. */
export const PROVIDER_AUTH_LOGIN_AMBIGUOUS = 'PROVIDER_AUTH_LOGIN_AMBIGUOUS';

/**
 * The VM returned logins that DevChain did not store. `ambiguous` needs a Release by the user;
 * `failed` covers every other reason. Holds names and fingerprints only, never content.
 */
export class ProviderAuthNotSavedError extends AppError {
  constructor(
    readonly ambiguous: string[],
    readonly failed: string[],
    /** Logins that no stored entry has. */
    readonly unsavedLogins: UnsavedLogin[],
    readonly keptLogins: KeptLogin[],
  ) {
    super(
      `The logins of ${[...ambiguous, ...failed].join(', ')} were not saved from the VM.`,
      ambiguous.length > 0 ? PROVIDER_AUTH_LOGIN_AMBIGUOUS : 'PROVIDER_AUTH_NOT_SAVED',
      409,
      { ambiguous, failed },
    );
  }
}

/** Providers whose one login file on the VM can belong to any of several held entries. */
export function ambiguousProviders(families: ReadonlyArray<{ provider: string }>): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { provider } of families) {
    if (PROVIDER_AUTH_ADAPTERS[provider]?.payloadKind !== 'files') continue;
    if (seen.has(provider)) repeated.add(provider);
    seen.add(provider);
  }
  return [...repeated];
}

export function ambiguousLoginMessage(providers: string[]): string {
  return (
    `The VM holds more than one ${providers.join(' and ')} login, so its newest login is not saved. ` +
    'On the Logins tab, release each one that this VM does not use, then retry. ' +
    'DevChain saves the login of the VM only into the entry of the same account.'
  );
}
