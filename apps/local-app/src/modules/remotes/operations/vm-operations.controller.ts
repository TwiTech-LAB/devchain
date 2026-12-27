import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiContract, ApiExcluded } from '../../../common/http/api-contract';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { RemoteOperation } from '../../storage/models/domain.models';
import { CreateVmSchema, DestroyVmSchema, ResetVmSchema } from './vm-operations.dto';
import { VmOperationsService } from './vm-operations.service';
import { RemoteSharedVmService } from '../services/remote-shared-vm.service';
import { RemotePhoneListService } from '../services/remote-phone-list.service';
import type { PhonesBeforeReset } from '../dtos/phones-before-reset.dto';
import { SharedVmNotifySchema } from '../host/shared-vm.contract';
import { vmAccessRequestPaths } from './remote-operation-api-contract';
import { VM_SIGN_INS_LOST_TEXT } from '../dtos/shared-vm.dto';

const IdSchema = z.string().uuid();

@ApiTags('vm-operations')
@Controller('api')
export class VmOperationsController {
  constructor(
    private readonly operations: VmOperationsService,
    private readonly sharedVm: RemoteSharedVmService,
    private readonly phoneList: RemotePhoneListService,
  ) {}

  @Get('remotes/:id/shared-vm')
  @ApiContract({
    id: 'remotes.get-shared-vm',
    summary: 'Read the users and connected projects on a shared VM before reset or destruction.',
    effect: 'read',
    routing: 'home',
  })
  @ApiOperation({ summary: 'Read current occupancy and last roster context for Reset or Destroy' })
  @ApiResponse({
    status: 200,
    description: 'Other users and connected project sets; unknown is explicit',
  })
  sharedVmContext(@Param('id') id: string): ReturnType<RemoteSharedVmService['context']> {
    return this.sharedVm.context(IdSchema.parse(id));
  }

  @Get('remotes/:id/phones-before-reset')
  @ApiExcluded({
    reason: 'human-only',
    note: 'A person sees which phones use only this VM before they reset it.',
  })
  @ApiOperation({ summary: 'Read the phones that only this VM knows, for the reset dialog' })
  @ApiResponse({ status: 200, description: 'The phones; readable is false if the VM cannot say' })
  phonesBeforeReset(@Param('id') id: string): Promise<PhonesBeforeReset> {
    return this.phoneList.phonesBeforeReset(IdSchema.parse(id));
  }

  @Post('remotes/:id/shared-vm/notify')
  @ApiContract({
    id: 'remotes.notify-shared-vm',
    summary: 'Send a notice to the other users of a shared VM.',
    effect: 'write',
    routing: 'home',
    body: SharedVmNotifySchema,
  })
  @HttpCode(200)
  @ApiOperation({ summary: 'Notify other users before Reset or Destroy' })
  @ApiResponse({ status: 200, description: 'Per-user best effort results' })
  notify(
    @Param('id') id: string,
    @Body() body: unknown,
  ): ReturnType<RemoteSharedVmService['notify']> {
    return this.sharedVm.notify(IdSchema.parse(id), SharedVmNotifySchema.parse(body));
  }

  @Post('vm-providers/:id/create-vm')
  @ApiContract({
    id: 'vm-providers.create-vm',
    summary:
      'Start creating and claiming a VM from the configured host image and return an operation ID.',
    effect: 'write',
    routing: 'home',
    description:
      'Poll remotes.get-operation with the returned operation ID. Choose provider logins and SSH access in the UI.',
    body: CreateVmSchema,
    secrets: { request: vmAccessRequestPaths },
  })
  @HttpCode(202)
  @ApiOperation({ summary: 'Create and claim a VM from the configured host image' })
  @ApiResponse({ status: 202, description: 'Persisted VM create operation' })
  create(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    return this.operations.create(IdSchema.parse(id), CreateVmSchema.parse(body));
  }

  @Post('remotes/:id/reset')
  @ApiContract({
    id: 'remotes.reset',
    summary: 'Start destroying and recreating a managed VM and return an operation ID.',
    effect: 'destructive',
    routing: 'home',
    description: `${VM_SIGN_INS_LOST_TEXT} Tell the user before you start. The replacement keeps its configured provider logins and reconnects projects. Poll remotes.get-operation with the returned operation ID.`,
    body: ResetVmSchema.nullable(),
    secrets: { request: vmAccessRequestPaths },
  })
  @HttpCode(202)
  @ApiOperation({
    summary: 'Reset a managed VM and reconnect its projects',
    description: VM_SIGN_INS_LOST_TEXT,
  })
  @ApiResponse({ status: 202, description: 'Persisted VM reset operation' })
  reset(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    return this.operations.reset(IdSchema.parse(id), ResetVmSchema.parse(body ?? {}));
  }

  @Post('remotes/:id/power-on')
  @ApiContract({
    id: 'remotes.power-on',
    summary: 'Start a stopped managed VM. Use remotes.list to check when DevChain is reachable.',
    effect: 'write',
    routing: 'home',
  })
  @HttpCode(200)
  @ApiOperation({ summary: 'Start a stopped managed VM' })
  @ApiResponse({ status: 200, description: 'The VM runs; DevChain on it may still be booting' })
  @ApiResponse({ status: 409, description: 'Not a managed VM, or a host operation is open' })
  powerOn(@Param('id') id: string): Promise<{ powerState: 'running' }> {
    return this.operations.powerOn(IdSchema.parse(id));
  }

  @Post('remotes/:id/destroy-vm')
  @ApiContract({
    id: 'remotes.destroy-vm',
    summary: 'Start destroying a managed VM and removing its registration. Return an operation ID.',
    effect: 'destructive',
    routing: 'home',
    description: `${VM_SIGN_INS_LOST_TEXT} Tell the user before you start. Poll remotes.get-operation with the returned operation ID.`,
    body: DestroyVmSchema.nullable(),
  })
  @HttpCode(202)
  @ApiOperation({
    summary: 'Destroy a managed VM and remove its remote registration',
    description: VM_SIGN_INS_LOST_TEXT,
  })
  @ApiResponse({ status: 202, description: 'Persisted VM destroy operation' })
  destroy(@Param('id') id: string, @Body() body: unknown): Promise<RemoteOperation> {
    return this.operations.destroy(IdSchema.parse(id), DestroyVmSchema.parse(body ?? {}));
  }
}
