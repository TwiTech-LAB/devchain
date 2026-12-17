import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';

const { url } = workerData as { url: string };
const port = parentPort!;
type Schedule = { start: number; phase: number; cadence: number; count: number };

// The two Nest apps share a thread. A timer on that thread would miss stalls before dispatch.
async function sample() {
  const started = performance.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  await response.arrayBuffer();
  if (!response.ok) throw new Error('Unhealthy synthetic host');
  return performance.now() - started;
}

port.once('message', ({ start, phase, cadence, count }: Schedule) => {
  void Promise.all(
    Array.from({ length: count }, async (_, i) => {
      await delay(Math.max(0, start + phase + i * cadence - performance.now()));
      return sample();
    }),
  ).then((samples) => port.postMessage(samples));
});
void sample().then(() => port.postMessage('ready'));
