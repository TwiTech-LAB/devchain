import type { EventName } from '../events/catalog';
import type { VaultRequestNotifierSubscriber } from './vault-request-notifier.subscriber';

type OnResolvedSpy = jest.SpiedFunction<VaultRequestNotifierSubscriber['onResolved']>;

/**
 * Waits until the notifier has received every published `vault.request.resolved` event and has
 * finished each one. The listener starts in a `setImmediate`, so one timer tick is not enough.
 * `onResolved` is read on each call, because a spec can set a new spy for each boot.
 */
export async function settleVaultNotices(
  published: ReadonlyArray<{ name: EventName }>,
  onResolved: () => OnResolvedSpy,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  const countResolvedEvents = () =>
    published.filter(({ name }) => name === 'vault.request.resolved').length;
  while (true) {
    const spy = onResolved();
    const expected = countResolvedEvents();
    const started = spy.mock.calls.length;
    if (started === expected) {
      await Promise.all(
        spy.mock.results.filter((result) => result.type === 'return').map((result) => result.value),
      );
      if (countResolvedEvents() === expected && spy.mock.calls.length === expected) return;
    } else if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for Vault notifier: ${expected} published, ${started} started`,
      );
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
