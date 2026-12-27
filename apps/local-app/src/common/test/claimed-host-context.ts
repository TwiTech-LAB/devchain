import { AsyncLocalStorage } from 'node:async_hooks';
import type { TestingModuleBuilder } from '@nestjs/testing';
import * as hostApiKey from '../../modules/remotes/host-api-key';
import type { TestInstance, TwoInstanceOptions } from './two-instance.fixture';

/**
 * Lets only the hosts of `startTwoInstances({ claimedHost })` be claimed VMs. Both apps share
 * `process.env`, so the claim record of the fixture alone would make home a VM too.
 *
 * Pass `configureModule` to the fixture and call `track` for each app that it started, also after a
 * restart. Direct calls into an app go through `on`, because they do not come over its server.
 */
export function claimOnlyHosts() {
  const running = new AsyncLocalStorage<'home' | 'host'>();
  const real = hostApiKey.isClaimedHost;
  const spy = jest
    .spyOn(hostApiKey, 'isClaimedHost')
    .mockImplementation((etcDir) => running.getStore() === 'host' && real(etcDir));

  const configureModule: NonNullable<TwoInstanceOptions['configureModule']> = (
    builder: TestingModuleBuilder,
    instance,
  ) => {
    // The timers and listeners of this app inherit it.
    running.enterWith(instance);
    return builder;
  };
  const name = (instance: TestInstance) => instance.name as 'home' | 'host';

  return {
    configureModule,
    track(instance: TestInstance): TestInstance {
      instance.app
        .getHttpServer()
        .prependListener('request', () => running.enterWith(name(instance)));
      return instance;
    },
    on: <T>(instance: TestInstance, call: () => T): T => running.run(name(instance), call),
    isHost: () => running.getStore() === 'host',
    restore: () => spy.mockRestore(),
  };
}
