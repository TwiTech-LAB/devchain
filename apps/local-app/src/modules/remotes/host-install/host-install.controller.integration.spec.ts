import { getEnvConfig } from '../../../common/config/env.config';
import { createApiTestApp } from '../../../common/test/api-test-app';
import { MIN_HOST_IMAGE_VERSION } from '../host-image';
import { HostInstallService, type HostInstallInputs } from './host-install.service';

const installInputs: HostInstallInputs = {
  pins: {
    nodeVersion: '24.21.0',
    syncthingVersion: '2.1.5',
    npmRegistry: 'https://registry.example.test/',
    bootstrap: {
      package: 'devchain-host-bootstrap',
      version: '0.1.0',
      sha256: 'a'.repeat(64),
    },
    aptPackages: ['curl'],
  },
  bootstrapTgzBase64: Buffer.from('bootstrap fixture').toString('base64'),
  bootstrapUnit: '[Service]\n',
  sysctlConfig: 'fs.inotify.max_user_watches=524288\n',
  aptPreference: 'Package: dbus-x11\n',
};

describe('Host install HTTP responses', () => {
  // HTTP injection covers query parsing and the rendered block in one request.
  it('renders each request disk minimum, the home port and the image version in the block', async () => {
    const fixture = await createApiTestApp();
    try {
      const service = fixture.app.get(HostInstallService);
      jest.spyOn(service, 'loadInputs').mockResolvedValue(installInputs);
      const line = (block: string, name: string) =>
        block.match(new RegExp(`^${name}=.*$`, 'm'))?.[0];

      for (const minDiskGib of [17, 18]) {
        const response = await fixture.app.inject({
          method: 'GET',
          url: `/api/remotes/host-install/block?minDiskGib=${minDiskGib}`,
        });

        expect(response.statusCode).toBe(200);
        const { block } = response.json<{ block: string }>();
        expect(line(block, 'DEVCHAIN_MIN_DISK_GIB')).toBe(`DEVCHAIN_MIN_DISK_GIB=${minDiskGib}`);
        expect(line(block, 'DEVCHAIN_HOME_PORT')).toBe(`DEVCHAIN_HOME_PORT=${getEnvConfig().PORT}`);
        expect(line(block, 'DEVCHAIN_IMAGE_VERSION')).toBe(
          `DEVCHAIN_IMAGE_VERSION='${MIN_HOST_IMAGE_VERSION}'`,
        );
      }
    } finally {
      await fixture.close();
    }
  });
});
