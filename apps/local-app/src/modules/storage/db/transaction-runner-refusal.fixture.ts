import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import Database from 'better-sqlite3';
import { TransactionRunner } from './transaction-runner';

const [path, entryPoint] = process.argv.slice(2);
const afterTurn = runInNewContext('(fn) => Promise.resolve().then(fn)') as (
  fn: () => void,
) => Promise<void>;

async function checkRefusal(makeResult: (insert: (name: string) => void) => unknown) {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec('CREATE TABLE items (name TEXT NOT NULL UNIQUE)');
    const statement = sqlite.prepare('INSERT INTO items VALUES (?)');
    const insert = (name: string) => {
      statement.run(name);
    };
    insert('existing');

    const runner = new TransactionRunner(sqlite);
    const write = () => {
      insert('before refusal');
      return makeResult(insert);
    };
    const throughOuter = async (nested: () => unknown) => {
      const { pending } = await runner.runImmediateQueued(() => {
        insert('outer');
        return { pending: (async () => nested())() };
      });
      return pending;
    };
    const opener = new Map<string, () => unknown>([
      ['immediate', () => runner.runImmediate<unknown>(write)],
      ['queued', () => runner.runImmediateQueued<unknown>(write)],
      ['standalone', () => runner.runImmediateQueuedOrJoin<unknown>(write)],
      ['joined', () => throughOuter(() => runner.runImmediateQueuedOrJoin<unknown>(write))],
      ['savepoint', () => throughOuter(() => runner.runInSavepoint<unknown>(write))],
    ]).get(path);
    assert.ok(opener, `Unknown transaction path ${path}`);

    await assert.rejects(async () => opener(), {
      name: 'TypeError',
      message: `${entryPoint} callback must be synchronous.`,
    });
    const nested = path === 'joined' || path === 'savepoint';
    assert.deepEqual(sqlite.prepare('SELECT name FROM items ORDER BY rowid').pluck().all(), [
      'existing',
      ...(nested ? ['outer'] : []),
    ]);
    assert.equal(sqlite.inTransaction, false);

    await setImmediate();
  } finally {
    sqlite.close();
  }
}

async function main() {
  let thenCalls = 0;
  await checkRefusal(() => ({
    then() {
      thenCalls += 1;
    },
  }));
  assert.equal(thenCalls, 0);

  await checkRefusal((insert) => {
    const promise = afterTurn(() => insert('existing'));
    assert.equal(promise instanceof Promise, false);
    return promise;
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
