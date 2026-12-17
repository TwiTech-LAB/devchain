import { ServiceUnavailableException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const pinsSchema = z
  .object({
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i),
    helperSha256: sha256Schema,
    installSha256: sha256Schema,
  })
  .strict();

export type HelperInstallPins = z.infer<typeof pinsSchema>;

export function readHelperInstallPins(): HelperInstallPins {
  const locations = [
    resolve(__dirname, 'helper-install-pins.json'),
    resolve(__dirname, '../../../../../packages/operator-helper/dist/helper-install-pins.json'),
  ];
  for (const location of locations) {
    try {
      return pinsSchema.parse(JSON.parse(readFileSync(location, 'utf8')));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) break;
    }
  }
  throw new ServiceUnavailableException('The DevChain helper installer build is unavailable.');
}
