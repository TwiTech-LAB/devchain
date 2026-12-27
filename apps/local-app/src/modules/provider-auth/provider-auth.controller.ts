import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { createLogger } from '../../common/logging/logger';
import { IntegrationAdmissionGuard } from '../../common/guards/integration-admission.guard';
import { ApiContract, ApiExcluded } from '../../common/http/api-contract';
import {
  CheckoutSchema,
  CreateProviderAuthStaticSchema,
  GenerateProviderAuthSchema,
  ImportDevinSchema,
  ImportOpencodeSchema,
  ProviderAuthGenerationIdSchema,
  ProviderAuthEntryIdSchema,
  RenameProviderAuthSchema,
  type OpencodeLoginDto,
  type PerProviderIdImportResult,
  type ProviderAuthEntryDto,
  type ProviderAuthListItem,
} from './provider-auth.dto';
import { ProviderAuthVaultService } from './provider-auth-vault.service';
import {
  ProviderAuthReleaseService,
  type ProviderAuthReleaseResult,
} from './provider-auth-release.service';
import {
  ProviderAuthGeneratorService,
  type ProviderAuthGeneration,
} from './provider-auth-generator.service';

const logger = createLogger('ProviderAuthController');

/** Bodies carry provider credentials; logs name routes and ids, never values. */
@UseGuards(IntegrationAdmissionGuard)
@Controller('api/provider-auth')
export class ProviderAuthController {
  constructor(
    private readonly vault: ProviderAuthVaultService,
    private readonly generator: ProviderAuthGeneratorService,
    private readonly releaseService: ProviderAuthReleaseService,
  ) {}

  @Get()
  @ApiContract({
    id: 'provider-auth.list',
    summary: 'List stored provider login metadata and VM checkout assignments.',
    effect: 'read',
    routing: 'home',
  })
  async list(): Promise<{ items: ProviderAuthListItem[] }> {
    logger.info('GET /api/provider-auth');
    return { items: await this.vault.list() };
  }

  @Post('static')
  @ApiExcluded({ reason: 'secret', note: 'Storing a static login requires the credential value.' })
  async createStatic(@Body() body: unknown): Promise<ProviderAuthEntryDto> {
    logger.info('POST /api/provider-auth/static');
    const data = CreateProviderAuthStaticSchema.parse(body);
    return this.vault.createStatic(data);
  }

  @Post('opencode-import')
  @ApiContract({
    id: 'provider-auth.import-opencode',
    summary: 'Import selected OpenCode logins from this machine and report the import outcomes.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    body: ImportOpencodeSchema,
  })
  async importOpencode(@Body() body: unknown): Promise<{ results: PerProviderIdImportResult[] }> {
    logger.info('POST /api/provider-auth/opencode-import');
    const { providerIds } = ImportOpencodeSchema.parse(body);
    return { results: await this.vault.importOpencode(providerIds) };
  }

  @Post('devin-import')
  @ApiContract({
    id: 'provider-auth.import-devin',
    summary: 'Store this machine’s Devin CLI login in the provider login Vault.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    body: ImportDevinSchema,
  })
  async importDevin(@Body() body: unknown): Promise<ProviderAuthEntryDto> {
    logger.info('POST /api/provider-auth/devin-import');
    const { label } = ImportDevinSchema.parse(body);
    return this.vault.importDevin(label);
  }

  /** Ids and fixed types only; the answer never carries a credential value or raw entry field. */
  @Get('opencode-logins')
  @ApiContract({
    id: 'provider-auth.list-opencode-logins',
    summary: 'List OpenCode provider IDs and whether each login can be imported.',
    effect: 'read',
    routing: 'home',
  })
  async listOpencodeLogins(): Promise<{ logins: OpencodeLoginDto[] }> {
    const logins = await this.vault.listOpencodeLogins();
    logger.info({ count: logins.length }, 'GET /api/provider-auth/opencode-logins');
    return { logins };
  }

  /** Starts an isolated login in a DevChain terminal; attach to `sessionId`, poll the status. */
  @Post('generate')
  @ApiContract({
    id: 'provider-auth.generate',
    summary: 'Start an isolated provider login for a person to finish in the DevChain UI.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    body: GenerateProviderAuthSchema,
  })
  async generate(@Body() body: unknown): Promise<ProviderAuthGeneration> {
    logger.info('POST /api/provider-auth/generate');
    const { provider, label } = GenerateProviderAuthSchema.parse(body);
    return this.generator.start(provider, label);
  }

  @Get('generate/:generationId')
  @ApiContract({
    id: 'provider-auth.get-generation',
    summary: 'Read an isolated login’s progress and the metadata of any stored entries.',
    effect: 'read',
    routing: 'home',
    secrets: { response: ['error'] },
  })
  getGeneration(@Param('generationId') generationId: string): ProviderAuthGeneration {
    return this.generator.get(ProviderAuthGenerationIdSchema.parse(generationId));
  }

  @Post('generate/:generationId/cancel')
  @ApiContract({
    id: 'provider-auth.cancel-generation',
    summary: 'Cancel an isolated provider login and close its terminal.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    secrets: { response: ['error'] },
  })
  @HttpCode(200)
  async cancelGeneration(
    @Param('generationId') generationId: string,
  ): Promise<ProviderAuthGeneration> {
    logger.info({ generationId }, 'POST /api/provider-auth/generate/:id/cancel');
    return this.generator.cancel(ProviderAuthGenerationIdSchema.parse(generationId));
  }

  @Patch(':id')
  @ApiContract({
    id: 'provider-auth.rename',
    summary: 'Change the label of a stored provider login.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    body: RenameProviderAuthSchema,
  })
  async rename(@Param('id') id: string, @Body() body: unknown): Promise<ProviderAuthEntryDto> {
    logger.info({ entryId: id }, 'PATCH /api/provider-auth/:id');
    const { label } = RenameProviderAuthSchema.parse(body);
    return this.vault.rename(ProviderAuthEntryIdSchema.parse(id), label);
  }

  @Delete(':id')
  @ApiContract({
    id: 'provider-auth.delete',
    summary: 'Delete a stored provider login from the Vault.',
    effect: 'destructive',
    routing: 'home',
    localOnly: true,
  })
  async delete(@Param('id') id: string): Promise<void> {
    logger.info({ entryId: id }, 'DELETE /api/provider-auth/:id');
    await this.vault.delete(ProviderAuthEntryIdSchema.parse(id));
  }

  @Post(':id/checkout')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person chooses which VM a stored provider login is assigned to.',
  })
  @HttpCode(200)
  async checkout(@Param('id') id: string, @Body() body: unknown): Promise<ProviderAuthEntryDto> {
    logger.info({ entryId: id }, 'POST /api/provider-auth/:id/checkout');
    const { remoteId } = CheckoutSchema.parse(body);
    return this.vault.checkout(ProviderAuthEntryIdSchema.parse(id), remoteId);
  }

  @Post(':id/release')
  @ApiContract({
    id: 'provider-auth.release',
    summary: 'Release a VM’s checkout of a provider login after attempting to sync it back.',
    effect: 'write',
    routing: 'home',
    localOnly: true,
    body: z.object({}).strict().nullish(),
  })
  @HttpCode(200)
  async release(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<ProviderAuthReleaseResult> {
    logger.info({ entryId: id }, 'POST /api/provider-auth/:id/release');
    z.object({})
      .strict()
      .parse(body ?? {});
    return this.releaseService.release(ProviderAuthEntryIdSchema.parse(id));
  }
}
