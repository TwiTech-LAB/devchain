import type Database from 'better-sqlite3';
import { reserveTransactionAdmission } from '../../modules/storage/db/transaction-admission';

/** Reserve a FIFO position without opening a SQLite transaction. */
export function holdTransactionAdmission(rawClient: Database.Database): {
  release: () => void;
  held: Promise<void>;
} {
  const reservation = reserveTransactionAdmission(rawClient);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = reservation.previous.then(() => gate).finally(reservation.release);
  return { release, held };
}
