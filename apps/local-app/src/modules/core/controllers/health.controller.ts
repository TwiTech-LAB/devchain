import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { ApiContract } from '../../../common/http/api-contract';
import { getEnvConfig } from '../../../common/config/env.config';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { HealthService } from '../services/health.service';

export interface HealthResponse {
  status: 'ok';
  timestamp: string;
  environment: string;
  version: string;
}

// Try to read version from root package.json (devchain-cli)
function getVersion(): string {
  try {
    // Try multiple possible locations for root package.json
    const possiblePaths = [
      // From dist/server/modules/core/controllers -> root (5 levels up)
      join(__dirname, '..', '..', '..', '..', '..', 'package.json'),
      // From apps/local-app/src/modules/core/controllers -> root (dev mode, 6 levels up)
      join(__dirname, '..', '..', '..', '..', '..', '..', 'package.json'),
      // From cwd (usually repo root)
      join(process.cwd(), 'package.json'),
    ];

    for (const pkgPath of possiblePaths) {
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
        // Only use if it's the root devchain-cli package
        if (pkg.name === 'devchain-cli' && pkg.version) {
          return pkg.version;
        }
      }
    }
  } catch {
    // Ignore errors
  }
  return 'unknown';
}

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  @ApiContract({
    id: 'health.check',
    summary: 'Check whether DevChain is responding on the selected instance.',
    routing: 'instance',
    effect: 'read',
  })
  @ApiOperation({ summary: 'Health check endpoint' })
  @ApiResponse({ status: 200, description: 'Service is healthy' })
  check(): HealthResponse {
    const config = getEnvConfig();
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      environment: config.NODE_ENV,
      version: getVersion(),
    };
  }

  @Get('ready')
  @ApiContract({
    id: 'health.get-readiness',
    summary: 'Read the selected DevChain instance’s readiness and dependency checks.',
    routing: 'instance',
    effect: 'read',
  })
  @ApiOperation({ summary: 'Readiness check endpoint' })
  @ApiResponse({ status: 200, description: 'Service is ready' })
  @ApiResponse({ status: 503, description: 'Service is not ready' })
  async ready() {
    const response = await this.healthService.getReadiness();

    if (!response.ready) {
      throw new ServiceUnavailableException(response);
    }

    return response;
  }
}
