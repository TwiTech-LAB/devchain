import { isOperatorLinkInstanceId } from '@devchain/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import { OperatorKeyIdentitySchema } from '../../operator-helper-settings';
import { readSettingValue, writeSettingValue } from '../project-settings-slices';

const KEY = 'operatorMcp.vmBindings';

const BindingSchema = z.object({
  cloudInstanceId: z.string().refine(isOperatorLinkInstanceId),
  certificateFingerprint: z.string().regex(/^[A-F0-9]{64}$/),
  key: OperatorKeyIdentitySchema.optional(),
});

export type OperatorVmBinding = z.infer<typeof BindingSchema>;
type UpdateBinding = (current: OperatorVmBinding | null) => OperatorVmBinding | null;

export class OperatorVmBindingsDelegate {
  private readonly transactions: TransactionRunner;

  constructor(private readonly sqlite: Database.Database) {
    this.transactions = new TransactionRunner(sqlite);
  }

  read(): Record<string, OperatorVmBinding> {
    const raw = readSettingValue(this.sqlite, KEY);
    if (raw === undefined) return {};
    try {
      return z.record(BindingSchema).parse(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  updateQueued(remoteId: string, mutate: UpdateBinding): Promise<boolean> {
    return this.transactions.runImmediateQueued(() => this.update(remoteId, mutate));
  }

  update(remoteId: string, mutate: UpdateBinding): boolean {
    this.transactions.assertActiveOwnership();
    const bindings = this.read();
    const current = Object.hasOwn(bindings, remoteId) ? bindings[remoteId] : null;
    const next = mutate(current);
    if (
      next?.cloudInstanceId === current?.cloudInstanceId &&
      next?.certificateFingerprint === current?.certificateFingerprint &&
      next?.key?.kid === current?.key?.kid &&
      next?.key?.publicKey === current?.key?.publicKey
    ) {
      return false;
    }
    if (next === null) delete bindings[remoteId];
    else bindings[remoteId] = next;
    writeSettingValue(this.sqlite, KEY, bindings);
    return true;
  }
}
