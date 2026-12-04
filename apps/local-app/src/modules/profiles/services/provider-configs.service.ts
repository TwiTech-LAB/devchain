import { Inject, Injectable } from '@nestjs/common';
import {
  ProfileProviderConfigStorage,
  STORAGE_SERVICE,
} from '../../storage/interfaces/storage.interface';
import {
  ProfileProviderConfig,
  UpdateProfileProviderConfig,
} from '../../storage/models/domain.models';

@Injectable()
export class ProviderConfigsService {
  constructor(@Inject(STORAGE_SERVICE) private readonly storage: ProfileProviderConfigStorage) {}

  async updateProviderConfig(
    id: string,
    data: UpdateProfileProviderConfig,
  ): Promise<ProfileProviderConfig> {
    return this.storage.updateProfileProviderConfig(id, data);
  }

  async deleteProviderConfig(id: string): Promise<void> {
    // The delete is a no-op for an unknown id; this read answers 404.
    await this.storage.getProfileProviderConfig(id);
    await this.storage.deleteProfileProviderConfig(id);
  }
}
