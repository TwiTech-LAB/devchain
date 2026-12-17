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
import { z } from 'zod';
import { ApiContract } from '../../../common/http/api-contract';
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
  @ApiContract({
    id: 'cloud.get-quiet-hours',
    summary: 'Read the cloud account’s notification quiet hours and timezone.',
    effect: 'read',
    routing: 'home',
  })
  async getQuietHours() {
    return this.forwardUpstream('GET', '/api/v1/preferences/quiet-hours');
  }

  @Get('smart-suppression')
  @ApiContract({
    id: 'cloud.get-smart-suppression',
    summary:
      'Read whether recent project activity suppresses cloud notifications and for how long.',
    effect: 'read',
    routing: 'home',
  })
  async getSmartSuppression() {
    return this.forwardUpstream('GET', '/api/v1/preferences/smart-suppression');
  }

  @Get('catalog')
  @ApiContract({
    id: 'cloud.list-notification-categories',
    summary: 'List notification categories and their available channels.',
    effect: 'read',
    routing: 'home',
  })
  async getCatalog() {
    return this.forwardUpstream('GET', '/api/v1/preferences/catalog');
  }

  @Get()
  @ApiContract({
    id: 'cloud.list-notification-preferences',
    summary: 'List the cloud account’s notification preferences by category and channel.',
    effect: 'read',
    routing: 'home',
  })
  async listPreferences() {
    return this.forwardUpstream('GET', '/api/v1/preferences');
  }

  @Put('categories/:category')
  @ApiContract({
    id: 'cloud.set-notification-category',
    summary: 'Enable or disable a notification channel for a category.',
    effect: 'write',
    routing: 'home',
    body: z.object({ channel: z.string(), enabled: z.boolean() }),
  })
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
  @ApiContract({
    id: 'cloud.set-quiet-hours',
    summary: 'Set notification quiet hours using minutes since midnight in the specified timezone.',
    effect: 'write',
    routing: 'home',
    body: z.object({
      enabled: z.boolean(),
      startMinutes: z.number(),
      endMinutes: z.number(),
      timezone: z.string(),
    }),
  })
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
  @ApiContract({
    id: 'cloud.set-smart-suppression',
    summary: 'Configure how long recent project activity suppresses cloud notifications.',
    effect: 'write',
    routing: 'home',
    body: z.object({ enabled: z.boolean(), windowMinutes: z.number() }),
  })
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
  @ApiContract({
    id: 'cloud.send-test-push',
    summary: 'Send a test push to one registered device or all devices on the cloud account.',
    effect: 'write',
    routing: 'home',
    body: z.object({ deviceId: z.string().nullish() }).nullish(),
  })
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
