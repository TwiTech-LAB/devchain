import { Body, Controller, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { z } from 'zod';
import { RemoteApiKeyManagementService } from '../auth/remote-api-key-management.service';
import { RemoteApiKeySchema } from '../dtos/remote.dto';

const IdSchema = z.string().uuid();
const KeyBodySchema = z.object({ apiKey: RemoteApiKeySchema }).strict();
const ResetBodySchema = z.object({}).strict();

@Controller('api/remotes/:id/api-key')
export class RemoteApiKeyController {
  constructor(private readonly keys: RemoteApiKeyManagementService) {}

  @Put()
  @ApiExcluded({
    reason: 'secret',
    note: 'A person enters the VM API key in the UI to verify and save it.',
  })
  @HttpCode(204)
  async enter(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { apiKey } = KeyBodySchema.parse(body);
    await this.keys.enter(IdSchema.parse(id), apiKey);
  }

  @Post('reset')
  @ApiContract({
    id: 'remotes.reset-api-key',
    summary:
      'Replace the VM API key and save the replacement on home, invalidating the previous key.',
    effect: 'destructive',
    routing: 'home',
    body: ResetBodySchema.nullable(),
  })
  @HttpCode(204)
  async reset(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    ResetBodySchema.parse(body ?? {});
    await this.keys.reset(IdSchema.parse(id));
  }
}
