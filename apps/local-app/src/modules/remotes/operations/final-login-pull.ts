import {
  ambiguousLoginMessage,
  PROVIDER_AUTH_LOGIN_AMBIGUOUS,
} from '../../provider-auth/provider-auth-not-saved.error';
import {
  PROVIDER_AUTH_LOGIN_NOT_STORED,
  unconfirmedLogins,
  unsavedLoginsText,
  type KeptLoginCopy,
  type UnsavedLogin,
} from '../../provider-auth/provider-auth.dto';
import type { LoginCopies } from '../../provider-auth/provider-auth-vault.service';
import type {
  ProviderAuthWritebackService,
  PullFamiliesResult,
} from '../../provider-auth/provider-auth-writeback.service';
import type { RemoteOperation } from '../../storage/models/domain.models';
import type { VmPowerState } from '../../vm-providers/vm-provider.port';
import { RemoteOperationStepRefusedError } from './remote-operation.errors';
import type { RemoteOperationStepRun } from './remote-operation.types';

export interface FinalLoginPullDetails {
  force: boolean;
  /** Reset and Destroy of a VM keep `VM_SIGN_INS_LOST_TEXT` here for every reader. */
  signInWarning?: string;
  familyPull?: PullFamiliesResult;
  /** The delete went on without a last read of the logins; `familyPull` is an earlier answer. */
  loginsNotReadAgain?: boolean;
  /**
   * Logins that only the VM has and that the user accepted to lose. This is not Force. Each one is
   * bound to the login that the user saw, so it stays valid and never covers a later sign-in.
   */
  confirmedUnsavedLogins?: UnsavedLogin[];
  /** Logins that only the VM has and that a person chose to store as new entries. */
  saveAsNewLogins?: UnsavedLogin[];
  /** The entries that this operation made for them; after a Cancel, the ones that stay. */
  savedLogins?: KeptLoginCopy[];
  /** Names of the copies that the Cancel deleted. */
  removedLogins?: string[];
}

/** What a read of the VM needs to store the chosen logins; each copy is on disk before it goes on. */
export function loginCopies({ details, progress }: RemoteOperationStepRun): LoginCopies {
  const { saveAsNewLogins = [], savedLogins = [] } = details as Partial<FinalLoginPullDetails>;
  return {
    chosen: saveAsNewLogins,
    existing: savedLogins,
    record: async (copy) => {
      const { savedLogins: before = [] } = details as Partial<FinalLoginPullDetails>;
      const others = before.filter(({ name, id }) => name !== copy.name || id !== copy.id);
      await progress({ savedLogins: [...others, copy] }, { durable: true });
    },
  };
}

/** The part of a Cancel that deletes the copies; returns what the cancelled operation reports. */
export async function removeSavedLogins(
  writeback: ProviderAuthWritebackService,
  { id, remoteId, details }: RemoteOperation,
): Promise<Record<string, unknown> | undefined> {
  const { savedLogins = [] } = details as Partial<FinalLoginPullDetails>;
  if (savedLogins.length === 0) return undefined;
  const { removed, kept } = await writeback.removeCopies(remoteId, id, savedLogins);
  return {
    savedLogins: kept,
    removedLogins: removed.map(({ name }) => name),
  } satisfies Partial<FinalLoginPullDetails>;
}

/** Stops before a login that only the VM has is lost, unless the user confirmed this very login. */
export function assertLossConfirmed(
  unsavedLogins: readonly UnsavedLogin[] | undefined,
  confirmedUnsavedLogins: readonly UnsavedLogin[] | undefined,
  canCancel: boolean,
): void {
  const lost = unconfirmedLogins(unsavedLogins, confirmedUnsavedLogins);
  if (lost.length === 0) return;
  const text = unsavedLoginsText(
    lost.map((login) => ({ ...login, name: login.name.replace(/^([^:]+):(.+)$/, '$1 ($2)') })),
  );
  throw new RemoteOperationStepRefusedError(
    PROVIDER_AUTH_LOGIN_NOT_STORED,
    `${text} Confirm to go on${canCancel ? ', or cancel' : ''}.`,
  );
}

/** Whether the VM answered, also when DevChain could not store what it returned. */
export function vmAnswered(pull: PullFamiliesResult): boolean {
  return pull.pulled || Boolean(pull.ambiguous) || Boolean(pull.notStored);
}

/**
 * After a saved delete attempt, the attempt itself can have stopped the VM. So a VM that does not
 * answer blocks the next delete, unless Proxmox reports it as stopped. A failed read proves nothing.
 * `familyPull` keeps the last answer: a silent VM does not settle its open question.
 */
export async function assertUnreadVmStopped(
  details: FinalLoginPullDetails,
  noAnswer: string,
  powerState: () => Promise<VmPowerState>,
): Promise<void> {
  if (!details.force) {
    const { familyPull: last, confirmedUnsavedLogins } = details;
    if (last && vmAnswered(last)) assertLoginsSaved(last, confirmedUnsavedLogins, false, noAnswer);
    if ((await powerState().catch(() => 'unknown')) !== 'stopped')
      throw new RemoteOperationStepRefusedError('REMOTE_OFFLINE', noAnswer);
  }
  details.loginsNotReadAgain = true;
}

/**
 * Stops an operation that destroys the VM when the newest logins are not stored on this PC.
 * Only the caller's saved, user-confirmed `force` may skip this check.
 */
export function assertLoginsSaved(
  pull: PullFamiliesResult,
  confirmedUnsavedLogins: readonly UnsavedLogin[] | undefined,
  canCancel: boolean,
  noAnswer: string,
): void {
  if (pull.pulled) {
    assertLossConfirmed(pull.unsavedLogins, confirmedUnsavedLogins, canCancel);
    return;
  }
  if (pull.ambiguous) {
    throw new RemoteOperationStepRefusedError(
      PROVIDER_AUTH_LOGIN_AMBIGUOUS,
      ambiguousLoginMessage(pull.ambiguous),
    );
  }
  throw new RemoteOperationStepRefusedError(
    'REMOTE_OFFLINE',
    pull.notStored
      ? `The VM returned its newest ${pull.notStored.join(' and ')} login, but DevChain could not store it. Retry, or choose Force to use the last stored logins.`
      : noAnswer,
  );
}
