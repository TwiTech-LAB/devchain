import { BadRequestException, Body, Controller, Get, HttpCode, Put, Query } from '@nestjs/common';
import { ApiExcluded } from '../../../common/http/api-contract';
import { hostRoutes, type HostHandlerResponse } from '../contract/host-routes';
import { HostHelperService } from './host-helper.service';
import { HostOperatorPublicSettingsService } from './host-operator-public-settings.service';

@ApiExcluded({
  reason: 'machine',
  note: 'Receives public Operator MCP settings from home and reports their applied revision.',
})
@Controller('api/host/operator-public-settings')
export class HostOperatorPublicSettingsController {
  constructor(
    private readonly helper: HostHelperService,
    private readonly service: HostOperatorPublicSettingsService,
  ) {}

  @Get('status')
  status(
    @Query('progress') progress?: string,
    @Query('permissions') permissions?: string,
  ): Promise<HostHandlerResponse<typeof hostRoutes.getOperatorPublicSettingsStatus, 200>> {
    this.helper.assertClaimedHost();
    return this.service.status(progress === '2', permissions === '1');
  }

  @Put()
  @HttpCode(202)
  async accept(
    @Body() body: unknown,
  ): Promise<HostHandlerResponse<typeof hostRoutes.putOperatorPublicSettings, 202>> {
    this.helper.assertClaimedHost();
    const parsed = hostRoutes.putOperatorPublicSettings.body.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid operator public settings');

    await this.service.accept(parsed.data);
    return { revision: parsed.data.revision };
  }
}
