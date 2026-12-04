import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { CloudSessionManagerService } from './cloud-session-manager.service';
import { callCloudUpstream } from './cloud-upstream';
import { RefreshGateService } from './refresh-gate.service';

@Injectable()
export class ProjectActivityReporterService {
  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
  ) {}

  async touchProject(projectId: string): Promise<null> {
    const normalizedProjectId = projectId.trim();
    if (!normalizedProjectId) {
      throw new HttpException('Project id is required', HttpStatus.BAD_REQUEST);
    }

    return this.forwardUpstream(
      'POST',
      `/api/v1/activity/projects/${encodeURIComponent(normalizedProjectId)}/touch`,
    );
  }

  private async forwardUpstream(method: string, path: string, body?: unknown): Promise<null> {
    const status = this.cloudSession.getStatus();
    if (!status.connected) throw new UnauthorizedException('Cloud is not connected');
    await callCloudUpstream(this.cloudSession, this.refreshGate, {
      service: 'notifications',
      method,
      path,
      body,
      readBody: false,
    });
    return null;
  }
}
