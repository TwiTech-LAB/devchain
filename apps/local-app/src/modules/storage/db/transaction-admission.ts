import type Database from 'better-sqlite3';

const tails = new WeakMap<Database.Database, Promise<void>>();

export function reserveTransactionAdmission(rawClient: Database.Database): {
  previous: Promise<void>;
  release: () => void;
} {
  const previous = tails.get(rawClient) ?? Promise.resolve();
  let release!: () => void;
  tails.set(
    rawClient,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  return { previous, release };
}
