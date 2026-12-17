import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export function p95(samples) {
  assert(samples.length && samples.every(Number.isFinite));
  return samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
}

export async function schedule(times, action, start = performance.now()) {
  for (const [index, ms] of times.entries()) {
    await delay(Math.max(0, start + ms - performance.now()));
    await action(index);
  }
}

export async function trials(scenario, run) {
  const rows = [];
  for (let trial = 1; trial <= 3; trial++) {
    const row = await run();
    rows.push(row);
    console.log(JSON.stringify({ scenario, trial, ...row }));
  }
  const median = {};
  for (const key of Object.keys(rows[0])) {
    median[key] = rows.map((r) => r[key]).sort((a, b) => a - b)[1];
  }
  console.log(JSON.stringify({ scenario, median }));
}
