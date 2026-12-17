'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, validateCanonical, summarize, evaluate } = require('./transcript-load');
const {
  decodeCursor,
  encodeCursor,
} = require('../src/modules/session-reader/services/transcript-cursor.ts');

// Pure contracts are the cheapest layer for rejecting misleading benchmark evidence.
function validReport() {
  return {
    config: { sessions: 1, fileMiB: 65, drainMs: 5000, acceptanceProfile: true },
    fixtures: [{ id: 'one', appends: 199, expectedFinalMessages: 8000 }],
    lastSummaryCounts: { one: 8000 },
    lastCanonicalCount: 8000,
    safetyAbort: null,
    exit: { code: 0 },
    drainMs: 100,
    pendingRequestsAtExit: 0,
    fixturesRemoved: true,
    sourceUnchanged: true,
    requests: [{ kind: 'canonical' }],
    final: {
      counters: {
        one: {
          peakParses: 1,
          peakHandlers: 1,
          updates: 10,
          completedHandlers: 10,
          activeParses: 0,
          activeHandlers: 0,
        },
      },
      lastWatcherCounts: { one: 8000 },
      errors: [],
      accountingFailures: [],
      cache: { budgetUsedBytes: 0 },
      transcriptReaders: 0,
      watchers: 0,
      queuedRefreshes: 0,
      httpActive: 0,
      cacheFlights: 0,
      readerFlights: 0,
    },
    summary: {
      append: { cpuMean: 30 },
      baselineTail: { samples: 20 },
      recoveryTail: { samples: 20 },
      recoveryCpuDelta: 2,
      canonicalCommitsDuringAppends: 10,
      requests: { canonical: { errors: 0 } },
    },
  };
}

test('acceptance evaluation rejects noncompletion, missing evidence, and changed thresholds', () => {
  assert(Object.values(evaluate(validReport())).every((value) => value === true));
  for (const [change, failedGate] of [
    [
      (r) => {
        r.final = undefined;
      },
      'completed',
    ],
    [
      (r) => {
        r.lastSummaryCounts.one = 7998;
      },
      'exactMessages',
    ],
    [
      (r) => {
        r.lastCanonicalCount = 7998;
      },
      'exactMessages',
    ],
    [
      (r) => {
        r.final.counters.one.peakParses = 2;
      },
      'concurrency',
    ],
    [
      (r) => {
        r.final.queuedRefreshes = 1;
      },
      'teardown',
    ],
    [
      (r) => {
        r.final.transcriptReaders = 1;
      },
      'teardown',
    ],
    [
      (r) => {
        r.pendingRequestsAtExit = 1;
      },
      'teardown',
    ],
    [
      (r) => {
        r.final.accountingFailures.push({ retained: 2, reported: 0 });
      },
      'accounting',
    ],
    [
      (r) => {
        r.summary.append.cpuMean = 50;
      },
      'cpuTarget',
    ],
    [
      (r) => {
        r.summary.recoveryCpuDelta = 10.1;
      },
      'recoveryCpu',
    ],
    [
      (r) => {
        r.summary.recoveryCpuDelta = null;
      },
      'recoveryCpu',
    ],
    [
      (r) => {
        r.summary.canonicalCommitsDuringAppends = 0;
      },
      'coherentLiveClient',
    ],
  ]) {
    const report = validReport();
    change(report);
    assert.equal(evaluate(report)[failedGate], false, failedGate);
  }
});

test('recovery uses the same-poll baseline and final ten seconds, not recovery peaks', () => {
  const report = {
    config: { baselineSec: 15, recoverySec: 20 },
    recoveryStartedAtSec: 45,
    requests: [],
    samples: [
      {
        phase: 'baseline',
        atSec: 4,
        cpuSeconds: 1,
        elapsedSeconds: 1,
        rssMiB: 500,
        transcriptReaders: 1,
      },
      {
        phase: 'baseline',
        atSec: 10,
        cpuSeconds: 0.1,
        elapsedSeconds: 1,
        rssMiB: 200,
        transcriptReaders: 0,
      },
      {
        phase: 'append',
        atSec: 30,
        cpuSeconds: 0.4,
        elapsedSeconds: 1,
        rssMiB: 700,
        transcriptReaders: 1,
      },
      {
        phase: 'recovery',
        atSec: 46,
        cpuSeconds: 1.5,
        elapsedSeconds: 1,
        rssMiB: 600,
        transcriptReaders: 1,
      },
      {
        phase: 'recovery',
        atSec: 60,
        cpuSeconds: 0.12,
        elapsedSeconds: 1,
        rssMiB: 250,
        transcriptReaders: 0,
      },
    ],
  };
  const result = summarize(report);
  assert.equal(result.baselineTail.cpuMean, 10);
  assert.equal(result.recoveryTail.cpuMean, 12);
  assert.equal(result.recoveryCpuDelta, 2);
  assert.equal(result.rssReclaimedFromAppendPeakMiB, 450);
});

test('combined response validation rejects mixed page generations and uncovered retention', () => {
  const index = {
    chunkIds: ['chunk-0', 'chunk-1'],
    totals: { messageCount: 3, chunkCount: 2 },
    cursor: Buffer.from('123:3:2').toString('base64url'),
    pages: [
      {
        cursor: 'chunk-0',
        size: 2,
        response: {
          totalCount: 2,
          nextCursor: null,
          prevCursor: null,
          chunks: [{ id: 'chunk-0' }, { id: 'chunk-1' }],
        },
      },
    ],
  };
  const validate = (input) => validateCanonical(input, 10, decodeCursor);
  const proof = {
    fileIdentity: '12:34',
    offset: 100,
    anchors: { headDigest: 'ab'.repeat(32), tailDigest: 'cd'.repeat(32) },
  };
  const current = encodeCursor(123, 3, 2, proof);
  const fields = Buffer.from(current, 'base64url').toString().split(':');
  assert.equal(fields.length, 9);
  for (const cursor of [index.cursor, encodeCursor(123, 3, 2), current]) {
    assert.equal(validate({ ...index, cursor }).messageCount, 3);
  }
  for (const raw of [
    '123:4:2',
    '123:3:1:2',
    '123:3:2:bad',
    '123:3:2:2:0',
    '123:3x:2',
    '9007199254740992:3:2',
    '-1:3:2',
    fields.with(6, '-1').join(':'),
    fields.with(8, 'bad').join(':'),
  ]) {
    assert.throws(() => validate({ ...index, cursor: Buffer.from(raw).toString('base64url') }));
  }
  for (const change of [
    (i) => i.totals.chunkCount++,
    (i) => i.pages.pop(),
    (i) => i.pages.push(i.pages[0]),
    (i) => (i.pages[0].cursor = 'chunk-1'),
    (i) => i.pages[0].size++,
    (i) => i.pages[0].response.totalCount++,
    (i) => (i.pages[0].response.nextCursor = 'chunk-0'),
    (i) => (i.pages[0].response.prevCursor = 'chunk-1'),
    (i) => (i.pages[0].response.chunks[1].id = 'chunk-new'),
  ]) {
    const mixed = structuredClone(index);
    change(mixed);
    assert.throws(() => validate(mixed));
  }
});

test('combined response rejects complete, aligned pages above the 200-body cap', () => {
  const chunkIds = Array.from({ length: 210 }, (_, i) => String(i));
  const pages = Array.from({ length: 21 }, (_, i) => ({
    cursor: chunkIds[i * 10],
    size: 10,
    response: {
      totalCount: 210,
      nextCursor: chunkIds[i * 10 + 10] ?? null,
      prevCursor: chunkIds[i * 10 - 1] ?? null,
      chunks: chunkIds.slice(i * 10, i * 10 + 10).map((id) => ({ id })),
    },
  }));
  const index = {
    chunkIds,
    totals: { messageCount: 300, chunkCount: 210 },
    cursor: encodeCursor(123, 300, 210),
    pages,
  };
  assert.throws(() => validateCanonical(index, 10, decodeCursor), /Unbounded combined response/);
  pages.splice(5, 1);
  assert.equal(validateCanonical(index, 10, decodeCursor).bodies, 200);
});

test('limits and shortened smoke runs cannot masquerade as acceptance scenarios', () => {
  const single = parseArgs(['--file-mib', '200', '--report', '/tmp/single.json']);
  assert.equal(single.childHeapMiB, 768);
  assert.equal(single.acceptanceProfile, true);
  const multiple = parseArgs(['--sessions', '4', '--report', '/tmp/multi.json']);
  assert.equal(multiple.childHeapMiB, 1536);
  assert.equal(multiple.rssCutoffMiB, 2048);
  assert.equal(
    parseArgs(['--append-sec', '1', '--report', '/tmp/smoke.json']).acceptanceProfile,
    false,
  );
  assert.throws(() => parseArgs(['--sessions', '5', '--report', '/tmp/too-many.json']));
});

test('the many-unviewed profile presets a mixed-format, one-viewed scenario', () => {
  const profile = parseArgs(['--profile', 'many-unviewed', '--report', '/tmp/many.json']);
  assert.equal(profile.sessions, 20);
  assert.equal(profile.fileMiB, 5);
  assert.equal(profile.viewedOnly, true);
  assert.deepEqual(profile.formats, ['codex', 'claude']);
  assert.equal(profile.acceptanceProfile, false); // never masquerades as a CPU-target acceptance run
  // Explicit flags still override the preset, within a bounded cap that lifts the four-session limit.
  assert.equal(
    parseArgs(['--profile', 'many-unviewed', '--sessions', '24', '--report', '/tmp/m.json'])
      .sessions,
    24,
  );
  assert.throws(() =>
    parseArgs(['--profile', 'many-unviewed', '--sessions', '41', '--report', '/tmp/m.json']),
  );
  assert.throws(() => parseArgs(['--profile', 'nope', '--report', '/tmp/m.json']));
});

function validManyUnviewedReport() {
  const counter = (full, incremental) => ({
    peakParses: 1,
    peakHandlers: 1,
    updates: 10,
    completedHandlers: 10,
    activeParses: 0,
    activeHandlers: 0,
    full,
    incremental,
  });
  return {
    config: {
      profile: 'many-unviewed',
      sessions: 3,
      fileMiB: 5,
      drainMs: 5000,
      acceptanceProfile: false,
    },
    fixtures: [
      { id: 'viewed', provider: 'codex', appends: 10, expectedFinalMessages: 100 },
      { id: 'unviewed-claude', provider: 'claude', appends: 10, expectedFinalMessages: 100 },
      { id: 'unviewed-codex', provider: 'codex', appends: 10, expectedFinalMessages: 100 },
    ],
    lastSummaryCounts: { viewed: 100, 'unviewed-claude': 100, 'unviewed-codex': 100 },
    lastCanonicalCount: 100,
    safetyAbort: null,
    exit: { code: 0 },
    drainMs: 100,
    pendingRequestsAtExit: 0,
    fixturesRemoved: true,
    sourceUnchanged: true,
    requests: [{ kind: 'canonical' }],
    telemetry: [
      { phase: 'baseline', cacheEntries: 1, hashedBytes: 500, cache: { budgetUsedBytes: 500 } },
      { phase: 'append', cacheEntries: 1, hashedBytes: 1500, cache: { budgetUsedBytes: 1200 } },
      { phase: 'append', cacheEntries: 1, hashedBytes: 2500, cache: { budgetUsedBytes: 1200 } },
    ],
    final: {
      counters: {
        viewed: counter(1, 9),
        'unviewed-claude': counter(0, 9),
        'unviewed-codex': counter(0, 9),
      },
      lastWatcherCounts: { viewed: 100, 'unviewed-claude': 100, 'unviewed-codex': 100 },
      errors: [],
      accountingFailures: [],
      cache: { budgetUsedBytes: 0 },
      transcriptReaders: 0,
      watchers: 0,
      queuedRefreshes: 0,
      httpActive: 0,
      cacheFlights: 0,
      readerFlights: 0,
    },
    summary: {
      append: { cpuMean: 30 },
      baselineTail: { samples: 20 },
      recoveryTail: { samples: 20 },
      recoveryCpuDelta: 2,
      canonicalCommitsDuringAppends: 10,
      requests: { canonical: { errors: 0 } },
    },
  };
}

test('many-unviewed gates reject entry growth, unviewed full parses, and a skipped viewed parse', () => {
  const base = evaluate(validManyUnviewedReport());
  // A passing run: cpuTarget is null for multi-session profiles, so allow the pass semantics.
  assert(Object.values(base).every((value) => value === true || value === null));
  assert.equal(base.unviewedHoldNoEntries, true);
  assert.equal(base.viewedIsBodyPath, true);
  assert.equal(base.fullParsesOnlyViewed, true);
  for (const [change, failedGate] of [
    [
      (r) => {
        r.telemetry[1].cacheEntries = 2;
      },
      'unviewedHoldNoEntries',
    ],
    [
      (r) => {
        r.final.counters['unviewed-claude'].full = 1;
      },
      'fullParsesOnlyViewed',
    ],
    [
      (r) => {
        r.final.counters.viewed.full = 0;
      },
      'viewedIsBodyPath',
    ],
  ]) {
    const report = validManyUnviewedReport();
    change(report);
    assert.equal(evaluate(report)[failedGate], false, failedGate);
  }
});
