import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Body,
} from '@nestjs/common';
import { ApiContract } from '../../../common/http/api-contract';
import { z } from 'zod';
import { StorageService, STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { McpProviderRegistrationService } from '../services/mcp-provider-registration.service';
import { createLogger } from '../../../common/logging/logger';
import { ProviderCliVersionProbe } from '../services/provider-cli-version-probe.service';
import { applyProviderCliNoUpdate, opencodeCommandArgs } from '../adapters/provider-cli-policy';
import { assertSupportedOpencodeVersion } from '../adapters/opencode-cli-version';
import { ProcessExecutor } from '../../terminal/services/process-executor/process-executor.port';

const logger = createLogger('ProviderModelsController');

const ProviderModelCreateSchema = z
  .object({
    name: z.string().min(1, 'name is required'),
  })
  .strict();

const ProviderModelBulkCreateSchema = z
  .object({
    models: z
      .array(
        z
          .object({
            name: z.string().min(1, 'name is required'),
            position: z.number().int().optional(),
          })
          .strict(),
      )
      .min(1, 'models must contain at least one item'),
  })
  .strict();

const ProviderModelCreateRequestSchema = z.union([
  ProviderModelCreateSchema,
  ProviderModelBulkCreateSchema,
]);

/** Flatten `devin models list --format json` → `families[].variants[].model_uid` in order, deduped. */
function parseDevinModelsJson(stdout: string): string[] {
  try {
    const doc = JSON.parse(stdout) as {
      families?: Array<{ variants?: Array<{ model_uid?: unknown }> }>;
    };
    // A Set keeps insertion order, so the first occurrence decides the position.
    const names = new Set<string>();
    for (const family of doc.families ?? []) {
      for (const variant of family.variants ?? []) {
        if (typeof variant.model_uid === 'string' && variant.model_uid) {
          names.add(variant.model_uid);
        }
      }
    }
    return [...names];
  } catch {
    throw new BadRequestException('Unable to parse devin models list output as JSON');
  }
}

@Controller('api/providers/:id/models')
export class ProviderModelsController {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      StorageService,
      | 'bulkCreateProviderModels'
      | 'createProviderModel'
      | 'deleteProviderModel'
      | 'getProvider'
      | 'listProviderModelsByProvider'
    >,
    private readonly mcpRegistration: McpProviderRegistrationService,
    private readonly executor: ProcessExecutor,
    private readonly versionProbe: ProviderCliVersionProbe,
  ) {}

  @Get()
  @ApiContract({
    id: 'providers.list-models',
    summary: 'List the saved model choices for a provider.',
    effect: 'read',
    routing: 'instance',
  })
  async listProviderModels(@Param('id') providerId: string) {
    logger.info({ providerId }, 'GET /api/providers/:id/models');
    await this.storage.getProvider(providerId);
    return this.storage.listProviderModelsByProvider(providerId);
  }

  @Post()
  @ApiContract({
    id: 'providers.add-models',
    summary: 'Add one model or an ordered batch of models to a provider.',
    effect: 'write',
    routing: 'instance',
    body: ProviderModelCreateRequestSchema,
  })
  async createProviderModel(@Param('id') providerId: string, @Body() body: unknown) {
    logger.info({ providerId }, 'POST /api/providers/:id/models');
    await this.storage.getProvider(providerId);
    const parsed = ProviderModelCreateRequestSchema.parse(body);

    if ('name' in parsed) {
      return this.storage.createProviderModel({
        providerId,
        name: parsed.name,
      });
    }

    const orderedNames = parsed.models
      .map((model, index) => ({
        name: model.name,
        position: model.position ?? Number.MAX_SAFE_INTEGER,
        index,
      }))
      .sort((a, b) => (a.position === b.position ? a.index - b.index : a.position - b.position))
      .map((item) => item.name);

    const result = await this.storage.bulkCreateProviderModels(providerId, orderedNames);
    return {
      ...result,
      total: result.added.length + result.existing.length,
    };
  }

  @Delete(':modelId')
  @ApiContract({
    id: 'providers.delete-model',
    summary: 'Delete a saved model choice from a provider.',
    effect: 'destructive',
    routing: 'instance',
  })
  async deleteProviderModel(@Param('id') providerId: string, @Param('modelId') modelId: string) {
    logger.info({ providerId, modelId }, 'DELETE /api/providers/:id/models/:modelId');
    await this.storage.getProvider(providerId);

    const models = await this.storage.listProviderModelsByProvider(providerId);
    if (!models.some((model) => model.id === modelId)) {
      throw new NotFoundException(`Provider model ${modelId} not found for provider ${providerId}`);
    }

    await this.storage.deleteProviderModel(modelId);
    return { success: true };
  }

  @Post('discover')
  @ApiContract({
    id: 'providers.discover-models',
    summary: 'Run the OpenCode, Antigravity, or Devin CLI and save the models it discovers.',
    effect: 'write',
    routing: 'instance',
  })
  async discoverProviderModels(@Param('id') providerId: string) {
    logger.info({ providerId }, 'POST /api/providers/:id/models/discover');
    const provider = await this.storage.getProvider(providerId);

    // Both opencode and agy expose a pipe-safe `<binary> models` subcommand that lists
    // one selectable model per line. agy's lines are DISPLAY names (e.g.
    // "Gemini 3.5 Flash (High)"), which agy's own `--model` flag accepts verbatim — so
    // the stored name doubles as the launch `--model` value, exactly like opencode.
    // Pricing correlation is handled separately by the shared `mapAgyModelToPricing`
    // family rules (P1-4) on the metrics-decoded id/display name, not by this list.
    const providerName = provider.name.toLowerCase();
    if (providerName !== 'opencode' && providerName !== 'agy' && providerName !== 'devin') {
      throw new BadRequestException(
        'Model discovery is only supported for the opencode, agy and devin providers',
      );
    }

    const resolution = await this.mcpRegistration.resolveBinary(provider);
    if (!resolution.success || !resolution.binaryPath) {
      throw new BadRequestException(resolution.message ?? 'Unable to resolve provider binary');
    }

    let argv =
      providerName === 'devin'
        ? [resolution.binaryPath, 'models', 'list', '--format', 'json']
        : [resolution.binaryPath, 'models'];
    let env: Record<string, string> | undefined;
    if (providerName === 'opencode') {
      const version = assertSupportedOpencodeVersion(
        await this.versionProbe.probe(providerName, resolution.binaryPath),
        resolution.binaryPath,
      );
      const command = applyProviderCliNoUpdate(
        providerName,
        opencodeCommandArgs(version, argv),
        process.env,
      );
      argv = command.argv;
      env = command.env;
    }

    const execResult = await this.executor.run({
      argv,
      env,
      mode: 'pipe',
      timeout: 30_000,
      outputLimits: { maxBytes: 1024 * 1024 },
    });

    if (execResult.timedOut) {
      throw new BadRequestException('Model discovery timed out after 30000ms');
    }

    if (!execResult.success) {
      const details = (execResult.stderr || execResult.stdout || '').trim();
      if (execResult.exitCode === null && !details) {
        throw new BadRequestException(`Provider binary not found: ${resolution.binaryPath}`);
      }
      throw new BadRequestException({
        message: `Model discovery command failed with exit code ${execResult.exitCode}`,
        details,
      });
    }

    // Other providers list one selectable model per line.
    const modelNames =
      providerName === 'devin'
        ? parseDevinModelsJson(execResult.stdout)
        : execResult.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);

    const result = await this.storage.bulkCreateProviderModels(providerId, modelNames);
    return {
      ...result,
      total: result.added.length + result.existing.length,
    };
  }
}
