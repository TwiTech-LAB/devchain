import { createHash } from 'node:crypto';
import {
  OperatorPublicSettingsSchema,
  type OperatorPublicSettings,
} from '../../settings/operator-public-settings';

export function operatorPublicSettingsRevision(settings: OperatorPublicSettings): string {
  return createHash('sha256')
    .update(JSON.stringify(OperatorPublicSettingsSchema.parse(settings)))
    .digest('hex');
}
