import { Injectable } from '@nestjs/common';
import type { ProviderAuthEntryDto } from './provider-auth.dto';
import { ProviderAuthVaultService } from './provider-auth-vault.service';
import {
  ProviderAuthWritebackService,
  type PullFamiliesResult,
} from './provider-auth-writeback.service';

/** `not-saved`: the VM has another login, or one that could not be matched. `no-login`: it has none. */
export type ProviderAuthReleasePullStatus =
  | 'pulled'
  | 'offline'
  | 'not-needed'
  | 'not-saved'
  | 'no-login';

export interface ProviderAuthReleaseResult {
  entry: ProviderAuthEntryDto;
  pullStatus: ProviderAuthReleasePullStatus;
}

@Injectable()
export class ProviderAuthReleaseService {
  constructor(
    private readonly vault: ProviderAuthVaultService,
    private readonly writeback: ProviderAuthWritebackService,
  ) {}

  async release(id: string): Promise<ProviderAuthReleaseResult> {
    const current = await this.vault.get(id);
    let pullStatus: ProviderAuthReleasePullStatus = 'not-needed';

    if (current.checkedOutRemoteId) {
      const pull = await this.writeback.pullFamiliesNow(current.checkedOutRemoteId);
      pullStatus = releasePullStatus(pull, current);
    }

    const entry = await this.vault.release(id);
    return { entry, pullStatus };
  }
}

/** An ambiguous login is released to settle it, so its missing pull is no fault of the VM. */
function releasePullStatus(
  pull: PullFamiliesResult,
  { id, provider }: Pick<ProviderAuthEntryDto, 'id' | 'provider'>,
): ProviderAuthReleasePullStatus {
  if (pull.ambiguous?.includes(provider)) return 'not-needed';
  const kept = pull.keptLogins?.find(({ entryId }) => entryId === id);
  if (kept) return kept.reason === 'no-login' ? 'no-login' : 'not-saved';
  const saved = pull.pulled || (pull.ambiguous && !pull.notStored?.includes(provider));
  return saved ? 'pulled' : 'offline';
}
