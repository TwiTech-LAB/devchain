import { ApiExcluded } from '../../../common/http/api-contract';
import { Controller, Get } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { MetricsService } from '../services/metrics.service';

@ApiTags('debug')
@ApiExcluded({ reason: 'presentation', note: 'Supplies metrics for the UI diagnostics view.' })
@Controller('api/debug')
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Get('metrics')
  @ApiOperation({ summary: 'Backend memory and cache counters snapshot' })
  @ApiResponse({ status: 200, description: 'Current metrics snapshot' })
  getMetrics() {
    return this.metricsService.getMetrics();
  }
}
