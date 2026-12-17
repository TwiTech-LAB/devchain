import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import { SessionCacheService } from '../../dist/modules/session-reader/services/session-cache.service.js';
import { TranscriptWatcherService } from '../../dist/modules/session-reader/services/transcript-watcher.service.js';
import { PricingService } from '../../dist/modules/session-reader/services/pricing.service.js';
import { MetricsService } from '../../dist/modules/metrics/services/metrics.service.js';
import { CodexSessionReaderAdapter } from '../../dist/modules/session-reader/adapters/codex-session-reader.adapter.js';
import { SessionReaderAdapterFactory } from '../../dist/modules/session-reader/adapters/session-reader-adapter.factory.js';
import { broadcastRegistry } from '../../dist/modules/events/catalog/broadcast-registry.js';
import { projectBroadcast } from '../../dist/modules/events/catalog/project-broadcast.js';
import replay from './replay.json' with { type: 'json' };
import { p95, schedule, trials } from './trials.mjs';

Logger.overrideLogger(false);
const id = '00000000-0000-4000-8000-000000000001';
const line = (type, payload) =>
  JSON.stringify({ timestamp: '2026-09-18T12:00:00.000Z', type, payload }) + '\n';
const message = (role, text) =>
  line('response_item', {
    type: 'message',
    role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  });
const open = (i) =>
  line('event_msg', { type: 'task_started', turn_id: String(i) }) + message('user', 'Inspect');
const short = (i) =>
  open(i) +
  message('assistant', 'Done') +
  line('event_msg', { type: 'task_complete', turn_id: String(i) });
const grow = (i) =>
  line('response_item', {
    type: 'function_call',
    name: 'read_file',
    arguments: '{}',
    call_id: String(i),
  }) +
  line('response_item', {
    type: 'function_call_output',
    output: 'x'.repeat(7500),
    call_id: String(i),
  });

async function run(growing) {
  const adapter = new CodexSessionReaderAdapter(new PricingService());
  const factory = new SessionReaderAdapterFactory();
  factory.registerAdapter(adapter);
  const cache = new SessionCacheService(new MetricsService());
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const sizes = [];
  const watcher = new TranscriptWatcherService(cache, factory, {
    async publish(name, payload) {
      if (name === 'session.transcript.updated') {
        const packet = projectBroadcast(broadcastRegistry[name][0], payload);
        sizes.push(Buffer.byteLength(JSON.stringify(packet)));
      }
    },
  });
  const dir = mkdtempSync(join(tmpdir(), 'resident-'));
  const file = join(dir, id + '.jsonl');
  try {
    cache.onModuleInit();
    writeFileSync(
      file,
      line('session_meta', { id }) +
        line('turn_context', { model: 'o3', context_window: 200000 }) +
        (growing ? open(0) : short(0)),
    );
    await cache.getOrParse(id, file, adapter);
    await watcher.startWatching(id, file, 'codex');
    assert(cache.getEntry(id));
    loop.enable();
    await schedule(
      replay.map(([at]) => at),
      (i) => appendFileSync(file, growing ? grow(i) : short(i + 1)),
    );
    const expected = growing ? 2 : 2 * (replay.length + 1);
    const deadline = performance.now() + 4000;
    while (performance.now() < deadline && sizes.length < replay.length) await delay(20);
    const full = await adapter.parseFullSession(file);
    const cached = cache.getEntry(id);
    assert.equal(cache.getCacheStats().evictions, 0);
    assert.equal(watcher.getLastKnownMessageCount(id), expected);
    assert.equal(cached.session.metrics.messageCount, full.metrics.messageCount);
    assert.equal(cached.lastSize, statSync(file).size);
    assert.equal(sizes.length, replay.length);
    return {
      updates: sizes.length,
      bytes: sizes.reduce((a, b) => a + b),
      projectedP95: p95(sizes),
      maxBytes: Math.max(...sizes),
      loopP95: loop.percentile(95) / 1e6,
    };
  } finally {
    loop.disable();
    watcher.onModuleDestroy();
    cache.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  }
}

await trials('growing', () => run(true));
await trials('short', () => run(false));
