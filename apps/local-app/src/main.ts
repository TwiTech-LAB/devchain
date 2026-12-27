import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { getEnvConfig } from './common/config/env.config';
import { HostResolver } from '@devchain/shared';
import { logger, createLogger } from './common/logging/logger';
import { writeRuntimeContextEndpointDiscovery } from './modules/runtime-context-capture/runtime-context-capture-files';
import { configureSwagger } from './common/http/swagger';
import { normalizeFastifyFrameworkError } from './common/http/runtime-route-classification';
import { removeGitShimFromPath } from './common/git-shim-paths';
import { hasUiBuild, resolveUiRoot } from './modules/ui/ui-root';
import { registerHostApiKeyBoundary } from './modules/remotes/host/host-api-key.setup';
import { registerHostTls } from './modules/remotes/host/host-tls.setup';
import { SessionUsageDrainService } from './modules/session-usage/session-usage-drain.service';

async function bootstrap() {
  removeGitShimFromPath();
  const config = getEnvConfig();
  const appLogger = createLogger('Bootstrap');

  // Configure logger levels based on LOG_LEVEL environment variable
  // Maps Pino log levels (used in env config) to NestJS log levels
  const logLevel = process.env.LOG_LEVEL?.toLowerCase() || 'info';
  const logLevels: Array<'error' | 'warn' | 'log' | 'debug' | 'verbose'> | false = (() => {
    switch (logLevel) {
      case 'silent':
      case 'fatal':
        return false; // Disable all logging
      case 'error':
        return ['error'];
      case 'warn':
        return ['error', 'warn'];
      case 'info':
      case 'log':
        return ['error', 'warn', 'log'];
      case 'debug':
        return ['error', 'warn', 'log', 'debug'];
      case 'trace':
      case 'verbose':
        return ['error', 'warn', 'log', 'debug', 'verbose'];
      default:
        return ['error', 'warn', 'log'];
    }
  })();

  // Configure Fastify logger based on LOG_LEVEL
  // When LOG_LEVEL is 'error', disable Fastify logging entirely for clean output
  const fastifyLogger =
    logLevel === 'error'
      ? false
      : {
          level: logLevel === 'warn' ? 'warn' : logLevel === 'debug' ? 'debug' : 'info',
        };

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: fastifyLogger,
      requestIdLogLabel: 'requestId',
      disableRequestLogging: logLevel === 'error', // Disable request logging in error-only mode
      frameworkErrors: normalizeFastifyFrameworkError,
    }),
    {
      logger: logLevels,
    },
  );

  registerHostApiKeyBoundary(app);
  registerHostTls(app);

  const uiPath = resolveUiRoot();
  const isProduction = config.NODE_ENV === 'production';

  if (isProduction && hasUiBuild(uiPath)) {
    appLogger.info({ path: uiPath }, 'UI asset routes enabled');
  } else if (!isProduction) {
    appLogger.info('Development mode: UI served by Vite dev server at http://127.0.0.1:5175');
  } else {
    appLogger.warn('UI build not found. Run `pnpm --filter local-app build:ui`.');
  }

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Handle graceful shutdown - run OnModuleDestroy hooks before exit
  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    appLogger.info({ signal }, 'Received shutdown signal, starting graceful shutdown...');
    try {
      await app.close();
      appLogger.info('Graceful shutdown complete');
    } catch (error) {
      appLogger.error({ error }, 'Error during graceful shutdown');
    }
    process.exit(0);
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

  configureSwagger(app);

  await app.listen(config.PORT, config.HOST);
  // After every start-up rehydrator: the drain reads provider sources.
  app.get(SessionUsageDrainService).start();

  // Resolve actual port (may differ from config.PORT when PORT=0 for OS-assigned ports)
  const serverAddress = app.getHttpServer().address();
  const actualPort =
    serverAddress && typeof serverAddress === 'object' ? serverAddress.port : config.PORT;
  const internalUrl = HostResolver.buildInternalBaseUrl({ host: config.HOST, port: actualPort });

  try {
    await writeRuntimeContextEndpointDiscovery(internalUrl);
  } catch (error) {
    appLogger.error({ error }, 'Failed to write runtime-context endpoint discovery file');
  }

  // Write runtime port file for parent process discovery.
  if (config.RUNTIME_PORT_FILE) {
    const { writeFileSync, mkdirSync } = await import('fs');
    const { dirname } = await import('path');
    try {
      mkdirSync(dirname(config.RUNTIME_PORT_FILE), { recursive: true });
      writeFileSync(
        config.RUNTIME_PORT_FILE,
        JSON.stringify({ port: actualPort, runtimeToken: config.RUNTIME_TOKEN ?? null }),
      );
      appLogger.info(
        { portFile: config.RUNTIME_PORT_FILE, actualPort },
        'Runtime port file written',
      );
    } catch (error) {
      appLogger.error(
        { error, portFile: config.RUNTIME_PORT_FILE },
        'Failed to write runtime port file',
      );
    }
  }

  const displayUrl = internalUrl;
  appLogger.info(
    {
      port: actualPort,
      bindHost: config.HOST,
      env: config.NODE_ENV,
    },
    `Application is running on: ${displayUrl}`,
  );
  appLogger.info(`API Documentation: ${displayUrl}/api/docs`);
}

bootstrap().catch((error) => {
  logger.fatal(error, 'Failed to start application');
  process.exit(1);
});
