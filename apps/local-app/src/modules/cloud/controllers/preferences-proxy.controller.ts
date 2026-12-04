import {
  Controller,
  Get,
  Put,
  Post,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { CloudSessionManagerService } from '../services/cloud-session-manager.service';
import { callCloudUpstream } from '../services/cloud-upstream';
import { RefreshGateService } from '../services/refresh-gate.service';

@Controller('api/cloud/preferences')
export class PreferencesProxyController {
  constructor(
    private readonly cloudSession: CloudSessionManagerService,
    private readonly refreshGate: RefreshGateService,
  ) {}

  // Declared before @Get() to prevent NestJS treating 'quiet-hours' as a dynamic segment
  @Get('quiet-hours')
  async getQuietHours() {
    return this.forwardUpstream('GET', '/api/v1/preferences/quiet-hours');
  }

  @Get('smart-suppression')
  async getSmartSuppression() {
    return this.forwardUpstream('GET', '/api/v1/preferences/smart-suppression');
  }

  @Get('catalog')
  async getCatalog() {
    return this.forwardUpstream('GET', '/api/v1/preferences/catalog');
  }

  @Get()
  async listPreferences() {
    return this.forwardUpstream('GET', '/api/v1/preferences');
  }

  @Put('categories/:category')
  async upsertCategory(
    @Param('category') category: string,
    @Body() body: { channel: string; enabled: boolean },
  ) {
    return this.forwardUpstream(
      'PUT',
      `/api/v1/preferences/categories/${encodeURIComponent(category)}`,
      body,
    );
  }

  @Put('quiet-hours')
  async upsertQuietHours(
    @Body()
    body: {
      enabled: boolean;
      startMinutes: number;
      endMinutes: number;
      timezone: string;
    },
  ) {
    return this.forwardUpstream('PUT', '/api/v1/preferences/quiet-hours', body);
  }

  @Put('smart-suppression')
  async upsertSmartSuppression(
    @Body()
    body: {
      enabled: boolean;
      windowMinutes: number;
    },
  ) {
    return this.forwardUpstream('PUT', '/api/v1/preferences/smart-suppression', body);
  }

  @Post('test-push')
  @HttpCode(HttpStatus.OK)
  async testPush(@Body() body?: { deviceId?: string }) {
    return this.forwardUpstream('POST', '/api/v1/preferences/test-push', body ?? {});
  }

  private async forwardUpstream(method: string, path: string, body?: unknown): Promise<unknown> {
    const status = this.cloudSession.getStatus();
    if (!status.connected) throw new UnauthorizedException('Cloud is not connected');
    return callCloudUpstream(this.cloudSession, this.refreshGate, {
      service: 'notifications',
      method,
      path,
      body,
    });
  }
}
