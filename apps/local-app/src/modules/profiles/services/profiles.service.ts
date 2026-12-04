import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  STORAGE_SERVICE,
  type AgentProfileStorage,
} from '../../storage/interfaces/storage.interface';
import type { AgentProfile, UpdateAgentProfile } from '../../storage/models/domain.models';

@Injectable()
export class ProfilesService {
  constructor(@Inject(STORAGE_SERVICE) private readonly storage: AgentProfileStorage) {}

  async updateProfile(id: string, data: UpdateAgentProfile): Promise<AgentProfile> {
    const { projectId, ...updates } = data;
    if (
      projectId !== undefined &&
      projectId !== (await this.storage.getAgentProfile(id)).projectId
    ) {
      throw new BadRequestException({
        message: 'Cannot change projectId of a profile',
        field: 'projectId',
      });
    }

    return this.storage.updateAgentProfile(id, updates);
  }
}
