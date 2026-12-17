import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createInterface } from 'node:readline';
import { CatalogBroadcasterService } from '../../dist/modules/events/services/catalog-broadcaster.service.js';
import { broadcastRegistry } from '../../dist/modules/events/catalog/broadcast-registry.js';
import { projectBroadcast } from '../../dist/modules/events/catalog/project-broadcast.js';
import replay from './replay.json' with { type: 'json' };
import { p95, schedule, trials } from './trials.mjs';

Logger.overrideLogger(false);
const event = 'session.transcript.updated';
const sessionId = '00000000-0000-4000-8000-000000000001';
const size = (packet) => Buffer.byteLength(JSON.stringify(packet));
const stamps = replay.map(([at]) => at);
assert.equal(stamps.length, 65);
assert.equal(
  replay.reduce((sum, [, bytes]) => sum + bytes, 0),
  17353254,
);

function packets(compact) {
  const base = { sessionId, transcriptPath: 'synthetic.jsonl' };
  const project = (payload) => projectBroadcast(broadcastRegistry[event][0], payload);
  return replay.map(([, bytes], i) => {
    if (compact)
      return { ...base, kind: 'full-refetch-required', sourceChangeKind: 'unknown-full-parse' };
    const payload = {
      ...base,
      kind: 'delta',
      newMessageCount: 1,
      metrics: { messageCount: i + 1, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      cursor: String(i + 1),
      prevCursor: String(i),
      replaceFromChunkIndex: 0,
      newChunkIds: ['0'],
      totalChunkCount: 1,
      deltaChunks: [{ text: '' }],
      deltaMessages: [],
    };
    payload.deltaChunks[0].text = 'x'.repeat(bytes - size(project(payload)));
    assert.equal(size(project(payload)), bytes);
    return payload;
  });
}

// Serialization shares a FIFO with terminal output. Propagation overlaps the next frame.
function downlink() {
  let free = 0;
  return (bytes) => {
    const now = performance.now();
    free = Math.max(now, free) + (bytes * 8) / 20000;
    return free - now + 20;
  };
}

async function until(check) {
  const limit = performance.now() + 3000;
  while (!check()) {
    assert(performance.now() < limit, 'Missing PTY output');
    await delay(5);
  }
}

async function run(compact) {
  const updates = packets(compact);
  const transmit = downlink();
  const events = new EventEmitter2();
  let bytes = 0,
    frames = 0,
    bodies = 0;
  const catalog = new CatalogBroadcasterService(events, {
    broadcastEvent(topic, type, payload) {
      const length = size({ topic, type, payload });
      transmit(length);
      bytes += length;
      frames++;
      if (payload.deltaChunks || payload.deltaMessages) bodies++;
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'echo-'));
  const args = ['-S', join(dir, 'tmux'), '-f', '/dev/null'];
  const env = { PATH: process.env.PATH, HOME: dir, TERM: 'xterm-256color', LANG: 'C.UTF-8' };
  let terminal;
  try {
    catalog.onModuleInit();
    // Raw mode gives exactly one provider echo per input, without line discipline echoes.
    terminal = spawn(
      'tmux',
      [
        ...args,
        '-C',
        'new-session',
        '-s',
        'echo',
        process.execPath,
        '-e',
        "process.stdin.setRawMode(true);process.stdin.pipe(process.stdout);process.stdout.write('READY')",
      ],
      { env, cwd: dir },
    );
    const starts = [],
      elapsed = [];
    let ready = false,
      received = 0,
      ordered = true;
    const key = (i) => String.fromCharCode(97 + (i % 26));
    // Control mode exposes raw PTY output without terminal redraws.
    createInterface({ input: terminal.stdout }).on('line', (line) => {
      const output = line.match(/^%output %\d+ (.*)$/)?.[1];
      if (!output) return;
      if (output === 'READY') {
        ready = true;
        return;
      }
      for (const token of output) {
        const index = received++;
        if (token !== key(index)) ordered = false;
        const wait = transmit(Buffer.byteLength(token));
        setTimeout(() => elapsed.push(performance.now() - starts[index]), wait);
      }
    });
    await until(() => ready);
    const press = async () => {
      const i = starts.length;
      starts.push(performance.now());
      await delay(20);
      terminal.stdin.write('send-keys -l ' + key(i) + '\n');
    };
    await press();
    await until(() => elapsed.length === 1);
    const start = performance.now();
    await Promise.all([
      schedule(
        stamps,
        (i) => {
          events.emit(event, updates[i]);
        },
        start,
      ),
      schedule(
        Array.from({ length: 100 }, (_, i) => i * 100),
        press,
        start,
      ),
    ]);
    await until(() => elapsed.length >= 101);
    assert(ordered && received === 101 && elapsed.length === 101);
    assert(frames > 0 && bytes > 0);
    if (compact) assert.equal(bodies, 0);
    return {
      frames,
      bodies,
      bytes,
      coldMs: elapsed[0],
      warmKeys: 100,
      warmP95: p95(elapsed.slice(1)),
      warmMax: Math.max(...elapsed.slice(1)),
    };
  } finally {
    catalog.onModuleDestroy?.();
    events.removeAllListeners();
    try {
      execFileSync('tmux', [...args, 'kill-server'], { env, stdio: 'ignore' });
    } catch {
      /* Already exited. */
    }
    terminal?.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

await trials('recorded', () => run(false));
await trials('compact', () => run(true));
