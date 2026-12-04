import Database from 'better-sqlite3';
import { AsyncResource } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { holdTransactionAdmission } from '../../../common/test/transaction-admission.helper';
import type { StorageService } from '../interfaces/storage.interface';
import { TransactionRunner } from './transaction-runner';

declare const storage: Pick<StorageService, 'runInSyncTransaction'>;

function recordExecStatements(sqlite: Database.Database, statements: string[]): Database.Database {
  return new Proxy(sqlite, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql: string) => {
          statements.push(sql);
          return target.exec(sql);
        };
      }
      return (target as unknown as Record<string | symbol, unknown>)[prop];
    },
  }) as Database.Database;
}

describe('TransactionRunner', () => {
  let sqlite: Database.Database;
  let runner: TransactionRunner;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    runner = new TransactionRunner(sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  it('commits on success', () => {
    runner.runImmediate(() => {
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('alpha');
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('beta');
    });

    const rows = sqlite.prepare('SELECT name FROM items ORDER BY id').all() as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual(['alpha', 'beta']);
  });

  it('returns the callback result', () => {
    const result = runner.runImmediate(() => {
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('gamma');
      return { inserted: true, count: 1 };
    });

    expect(result).toEqual({ inserted: true, count: 1 });
  });

  it('rolls back on thrown error', () => {
    sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('existing');

    expect(() =>
      runner.runImmediate(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-vanish');
        throw new Error('domain error');
      }),
    ).toThrow('domain error');

    const rows = sqlite.prepare('SELECT name FROM items').all() as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual(['existing']);
  });

  it('re-throws domain errors after rollback', () => {
    class ConflictError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'ConflictError';
      }
    }

    const thrown = new ConflictError('version mismatch');

    try {
      runner.runImmediate(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-vanish');
        throw thrown;
      });
      fail('expected error');
    } catch (error) {
      expect(error).toBe(thrown);
      expect((error as Error).name).toBe('ConflictError');
      expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([]);
    }
  });

  it('logs rollback failure without masking original error', () => {
    let rollbackCalled = false;
    const fakeClient = {
      exec: (sql: string) => {
        if (sql === 'BEGIN IMMEDIATE') return;
        if (sql === 'ROLLBACK') {
          rollbackCalled = true;
          throw new Error('disk I/O error');
        }
      },
    } as unknown as Database.Database;

    const faultyRunner = new TransactionRunner(fakeClient);

    expect(() =>
      faultyRunner.runImmediate(() => {
        throw new Error('original error');
      }),
    ).toThrow('original error');

    expect(rollbackCalled).toBe(true);
  });

  it('uses BEGIN IMMEDIATE (not deferred)', () => {
    const execCalls: string[] = [];
    const proxyRunner = new TransactionRunner(recordExecStatements(sqlite, execCalls));
    proxyRunner.runImmediate(() => {
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('test');
    });

    expect(execCalls[0]).toBe('BEGIN IMMEDIATE');
    expect(execCalls[1]).toBe('COMMIT');
  });

  it('rejects a thenable and rolls back the work it did before returning', () => {
    expect(() =>
      runner.runImmediate<unknown>(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-rollback');
        return { then: () => undefined };
      }),
    ).toThrow('runImmediate callback must be synchronous.');

    expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([]);
  });

  it('requires synchronous callbacks in the type system', () => {
    if (false) {
      // @ts-expect-error Async callbacks return promises.
      runner.runImmediate(async () => 1);
      // @ts-expect-error Async callbacks return promises.
      void runner.runImmediateQueued(async () => 1);
      // @ts-expect-error Async callbacks return promises.
      void runner.runImmediateQueuedOrJoin(async () => 1);
      // @ts-expect-error A possible promise is enough to reject the callback.
      void runner.runImmediateQueued(() => (Math.random() ? 1 : Promise.resolve(1)));
    }
  });

  it('requires synchronous callbacks with an explicit void result in lint', () => {
    if (false) {
      const asyncWrite = async () => {};
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- proves the rule refuses a void async callback
      runner.runImmediate<void>(async () => {});
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- proves the rule refuses a void async callback
      void runner.runImmediateQueued<void>(async () => {});
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- proves the rule refuses a void async callback
      void runner.runImmediateQueuedOrJoin<void>(async () => {});
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- proves the rule refuses a void async callback
      void storage.runInSyncTransaction<void>(asyncWrite);
    }
  });

  it('accepts synchronous blocks and void helpers', async () => {
    const insert = sqlite.prepare('INSERT INTO items (name) VALUES (?)');
    function insertFromHelper(): void {
      insert.run('helper');
    }
    runner.runImmediate(() => {
      insert.run('inferred');
    });
    await runner.runImmediateQueued(insertFromHelper);
    await runner.runImmediateQueuedOrJoin<void>(() => {
      insert.run('explicit');
    });

    expect(sqlite.prepare('SELECT name FROM items ORDER BY id').pluck().all()).toEqual([
      'inferred',
      'helper',
      'explicit',
    ]);
  });

  // Strict rejection mode in a separate process catches a rejection that escapes the caller.
  it.each([
    ['immediate', 'runImmediate'],
    ['queued', 'runImmediateQueued'],
    ['standalone', 'runImmediateQueuedOrJoin'],
    ['joined', 'runImmediateQueuedOrJoin'],
    ['savepoint', 'runInSavepoint'],
  ])(
    'rolls back a refused callback and contains its rejection through %s',
    async (path, entryPoint) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        LOG_LEVEL: 'error',
        MCP_STDIO: 'false',
        TS_NODE_PROJECT: join(__dirname, '../../../../tsconfig.json'),
      };
      delete env.JEST_WORKER_ID;
      const { stderr } = await promisify(execFile)(
        process.execPath,
        [
          '--unhandled-rejections=strict',
          '-r',
          require.resolve('ts-node/register/transpile-only'),
          join(__dirname, 'transaction-runner-refusal.fixture.ts'),
          path,
          entryPoint,
        ],
        { env, timeout: 10_000 },
      );
      const logs = stderr
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));

      expect(logs).toEqual([
        expect.objectContaining({
          level: 50,
          context: 'TransactionRunner',
          entryPoint,
          err: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_UNIQUE' }),
        }),
      ]);
    },
    15_000,
  );

  it('reserves FIFO positions before callers yield across runner instances', async () => {
    const secondRunner = new TransactionRunner(sqlite);
    const order: string[] = [];
    const { held, release } = holdTransactionAdmission(sqlite);
    const first = runner.runImmediateQueued(() => {
      order.push('first');
    });
    const second = secondRunner.runImmediateQueuedOrJoin(() => {
      order.push('second');
    });

    try {
      await Promise.resolve();
      expect(sqlite.inTransaction).toBe(false);
      expect(order).toEqual([]);
    } finally {
      release();
      await Promise.all([held, first, second]);
    }

    expect(order).toEqual(['first', 'second']);
  });

  it('admits the next queued writer after a rollback', async () => {
    const rejected = runner.runImmediateQueued(() => {
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-rollback');
      throw new Error('job failed');
    });
    const next = new TransactionRunner(sqlite).runImmediateQueued(() => {
      sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('survived');
    });

    await expect(rejected).rejects.toThrow('job failed');
    await next;

    expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([{ name: 'survived' }]);
  });

  it('rejects strict queued admission from the same owner across runner instances', async () => {
    const secondRunner = new TransactionRunner(sqlite);
    const { nested } = await runner.runImmediateQueued(() => ({
      nested: secondRunner.runImmediateQueued(() => undefined),
    }));

    await expect(nested).rejects.toThrow(
      'Nested queued transaction admission on the same SQLite client is not allowed.',
    );
  });

  describe('runImmediateQueued', () => {
    it('executes a synchronous callback between BEGIN IMMEDIATE and COMMIT', async () => {
      const calls: string[] = [];
      const queuedRunner = new TransactionRunner(recordExecStatements(sqlite, calls));

      const result = await queuedRunner.runImmediateQueued(() => {
        calls.push('callback');
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('queued');
        return 'value';
      });

      expect(result).toBe('value');
      expect(calls).toEqual(['BEGIN IMMEDIATE', 'callback', 'COMMIT']);
    });

    it('rejects Promise-returning callbacks and rolls back their synchronous work', async () => {
      await expect(
        runner.runImmediateQueued<unknown>(() => {
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-rollback');
          return Promise.resolve('not-synchronous');
        }),
      ).rejects.toThrow('runImmediateQueued callback must be synchronous.');

      expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([]);
    });
  });

  describe('runImmediateQueuedOrJoin', () => {
    it('joins the exact owner across runner instances using a savepoint', async () => {
      const statements: string[] = [];
      const proxy = recordExecStatements(sqlite, statements);
      const owner = new TransactionRunner(proxy);
      const participant = new TransactionRunner(proxy);

      const { joined } = await owner.runImmediateQueued(() => ({
        joined: participant.runImmediateQueuedOrJoin(() => {
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('joined');
        }),
      }));
      await joined;

      expect(statements[0]).toBe('BEGIN IMMEDIATE');
      expect(statements[1]).toMatch(/^SAVEPOINT devchain_vm_\d+$/);
      expect(statements[2]).toMatch(/^RELEASE SAVEPOINT devchain_vm_\d+$/);
      expect(statements[3]).toBe('COMMIT');
      expect(statements.filter((statement) => statement === 'BEGIN IMMEDIATE')).toHaveLength(1);
      expect(statements.filter((statement) => statement === 'COMMIT')).toHaveLength(1);
      expect(statements).not.toContain('ROLLBACK');
    });

    it('includes successful joined work in an outer rollback', async () => {
      const participant = new TransactionRunner(sqlite);

      let joined!: Promise<void>;
      await expect(
        runner.runImmediateQueued(() => {
          joined = participant.runImmediateQueuedOrJoin(() => {
            sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('joined');
          });
          throw new Error('outer failure');
        }),
      ).rejects.toThrow('outer failure');
      await joined;

      expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([]);
    });

    it('rolls back a caught joined failure without rolling back outer work', async () => {
      const participant = new TransactionRunner(sqlite);

      const { failed } = await runner.runImmediateQueued(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('before');
        const failed = participant.runImmediateQueuedOrJoin(() => {
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('failed-join');
          throw new Error('joined failure');
        });
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('after');
        return { failed };
      });
      await expect(failed).rejects.toThrow('joined failure');

      const rows = sqlite.prepare('SELECT name FROM items ORDER BY id').all() as { name: string }[];
      expect(rows.map((row) => row.name)).toEqual(['before', 'after']);
    });

    it('runs back-to-back same-owner synchronous bodies before yielding', async () => {
      const participant = new TransactionRunner(sqlite);
      const order: string[] = [];

      const { first, second } = await runner.runImmediateQueued(() => {
        const first = participant.runImmediateQueuedOrJoin(() => {
          order.push('first');
        });
        const second = participant.runImmediateQueuedOrJoin(() => {
          order.push('second');
        });
        order.push('scheduled');

        return { first, second };
      });
      await Promise.all([first, second]);

      expect(order).toEqual(['first', 'second', 'scheduled']);
    });

    it('uses a unique savepoint for each joined operation', async () => {
      const statements: string[] = [];
      const proxy = recordExecStatements(sqlite, statements);
      const owner = new TransactionRunner(proxy);
      const participant = new TransactionRunner(proxy);

      const joined = await owner.runImmediateQueued(() => [
        participant.runImmediateQueuedOrJoin(() => undefined),
        participant.runImmediateQueuedOrJoin(() => undefined),
      ]);
      await Promise.all(joined);

      const savepoints = statements
        .filter((statement) => statement.startsWith('SAVEPOINT '))
        .map((statement) => statement.slice('SAVEPOINT '.length));
      expect(savepoints).toHaveLength(2);
      expect(new Set(savepoints).size).toBe(2);
    });

    it('rejects thenables and rolls back standalone synchronous work', async () => {
      await expect(
        runner.runImmediateQueuedOrJoin<unknown>(() => {
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-rollback');
          return Promise.resolve('not-synchronous');
        }),
      ).rejects.toThrow('runImmediateQueuedOrJoin callback must be synchronous.');

      expect(sqlite.prepare('SELECT name FROM items').all()).toEqual([]);
    });

    it('rejects thenables and rolls back only the joined savepoint', async () => {
      const participant = new TransactionRunner(sqlite);

      const { failed } = await runner.runImmediateQueued(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('outer');
        const failed = participant.runImmediateQueuedOrJoin<unknown>(() => {
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('should-rollback');
          return Promise.resolve('not-synchronous');
        });
        return { failed };
      });
      await expect(failed).rejects.toThrow(
        'runImmediateQueuedOrJoin callback must be synchronous.',
      );

      const rows = sqlite.prepare('SELECT name FROM items').all() as { name: string }[];
      expect(rows.map((row) => row.name)).toEqual(['outer']);
    });

    it('commits a standalone synchronous body before its scheduled microtask runs', async () => {
      const order: string[] = [];
      const proxy = recordExecStatements(sqlite, order);
      const standalone = new TransactionRunner(proxy);

      await standalone.runImmediateQueuedOrJoin(() => {
        order.push('callback');
        queueMicrotask(() => {
          order.push('microtask');
          sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('after-commit');
        });
      });

      expect(order).toEqual(['BEGIN IMMEDIATE', 'callback', 'COMMIT', 'microtask']);
      expect(sqlite.prepare('SELECT name FROM items').all()).toHaveLength(1);
    });

    it('queues an unrelated context instead of joining an active transaction', async () => {
      const participant = new TransactionRunner(sqlite);
      const unrelated = new AsyncResource('unrelated request');
      const order: string[] = [];

      const { pending } = await runner.runImmediateQueued(() => {
        const pending = unrelated.runInAsyncScope(() =>
          participant.runImmediateQueuedOrJoin(() => {
            order.push('unrelated');
          }),
        );
        order.push('owner');
        return { pending };
      });
      await pending;
      expect(order).toEqual(['owner', 'unrelated']);
    });

    it('does not let a stale token join a newer owner on the same client', async () => {
      const participant = new TransactionRunner(sqlite);
      const stale = await runner.runImmediateQueued(() => new AsyncResource('previous owner'));
      const order: string[] = [];

      const { pending } = await runner.runImmediateQueued(() => {
        const pending = stale.runInAsyncScope(() =>
          participant.runImmediateQueuedOrJoin(() => {
            order.push('stale request');
          }),
        );
        order.push('new owner');
        return { pending };
      });
      await pending;
      expect(order).toEqual(['new owner', 'stale request']);
    });

    it('releases admission after standalone failure', async () => {
      const participant = new TransactionRunner(sqlite);
      const failed = runner.runImmediateQueuedOrJoin(() => {
        throw new Error('failed');
      });
      const next = participant.runImmediateQueuedOrJoin(() => {
        sqlite.prepare('INSERT INTO items (name) VALUES (?)').run('next');
      });

      await expect(failed).rejects.toThrow('failed');
      await expect(next).resolves.toBeUndefined();
      expect(sqlite.prepare('SELECT name FROM items').all()).toHaveLength(1);
    });
  });
});
