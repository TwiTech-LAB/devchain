import { Module } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import { EventsCoreModule } from '../events/events-core.module';
import { SessionTerminalRuntimeModule } from '../session-terminal-runtime/session-terminal-runtime.module';
import { ProcessExecutorModule } from './services/process-executor/process-executor.module';
import { GuestDeliveryService } from './services/guest-delivery.service';
import { TerminalDeliveryFacade } from './services/terminal-delivery-facade.service';
import { TerminalSessionRegistry } from './services/terminal-session/terminal-session-registry';
import { TerminalGateway } from './gateways/terminal.gateway';
import { PtyService } from './services/pty.service';
import { TerminalIOService } from './services/terminal-io/terminal-io.service';
import { TerminalDeliveryModule } from './terminal-delivery.module';
import { TerminalModule } from './terminal.module';
import { HumanPromptStateService } from './services/human-prompt-state.service';
import { HumanPromptInputService } from './services/human-prompt-input.service';

describe('Terminal delivery wrappers', () => {
  let moduleRef: TestingModule;
  let terminalIO: jest.Mocked<Pick<TerminalIOService, 'deliverImmediate' | 'checkSession'>>;
  let guestDelivery: GuestDeliveryService;
  let deliveryFacade: TerminalDeliveryFacade;

  beforeEach(async () => {
    terminalIO = {
      deliverImmediate: jest.fn().mockResolvedValue({
        confirmed: true,
        nonce: 'nonce-1',
        retryCount: 0,
      }),
      checkSession: jest.fn().mockResolvedValue('alive'),
    };

    moduleRef = await Test.createTestingModule({
      providers: [
        GuestDeliveryService,
        TerminalDeliveryFacade,
        { provide: TerminalIOService, useValue: terminalIO },
      ],
    }).compile();

    guestDelivery = moduleRef.get(GuestDeliveryService);
    deliveryFacade = moduleRef.get(TerminalDeliveryFacade);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  it('GuestDeliveryService delegates to immediate terminal delivery with guest defaults', async () => {
    await expect(guestDelivery.deliverToGuest({ name: 'guest-tmux' }, 'hello')).resolves.toEqual({
      delivered: true,
    });

    expect(terminalIO.deliverImmediate).toHaveBeenCalledWith({ name: 'guest-tmux' }, 'hello', {
      submitKeys: ['Enter'],
      confirm: false,
      requireForegroundProgram: false,
    });
  });

  it('forwards a registered target and withholds private errors from the recipient result', async () => {
    const registration = {
      guestId: 'guest-1',
      sessionIdentity: '100 $0 1700000000',
      projectId: 'project-1',
      tmuxSessionId: 'guest-tmux',
      isCurrent: async () => true,
    };
    terminalIO.deliverImmediate.mockRejectedValue(new Error('private storage sentinel'));
    const target = { name: 'guest-tmux', registration };
    await expect(guestDelivery.deliverToGuest(target, 'hello')).resolves.toEqual({
      delivered: false,
      error: 'Guest delivery failed',
    });
    expect(terminalIO.deliverImmediate).toHaveBeenCalledWith(target, 'hello', {
      submitKeys: ['Enter'],
      confirm: false,
      requireForegroundProgram: false,
    });
  });

  it('GuestDeliveryService maps terminal delivery errors to result objects', async () => {
    terminalIO.deliverImmediate.mockRejectedValue(new Error('tmux failed'));

    await expect(
      guestDelivery.deliverToGuest({ name: 'guest-tmux' }, 'hello', { submitKeys: ['Escape'] }),
    ).resolves.toEqual({ delivered: false, error: 'tmux failed' });
  });

  it('TerminalDeliveryFacade refuses agent delivery without a tmux session', async () => {
    await expect(deliveryFacade.deliverToAgent({ tmuxSessionId: null }, 'hello')).resolves.toEqual({
      delivered: false,
      error: 'NO_TMUX_SESSION',
    });

    expect(terminalIO.deliverImmediate).not.toHaveBeenCalled();
  });

  it('TerminalDeliveryFacade cannot promote agent options to human input', async () => {
    const options = { submitKeys: ['Enter'], humanPrompt: true };
    await expect(
      deliveryFacade.deliverToAgent({ tmuxSessionId: 'agent-tmux' }, 'hello', options),
    ).resolves.toEqual({ delivered: true });

    expect(terminalIO.deliverImmediate).toHaveBeenCalledWith({ name: 'agent-tmux' }, 'hello', {
      humanPrompt: false,
      submitKeys: ['Enter'],
      confirm: false,
    });
  });
});

describe('TerminalDeliveryModule shape', () => {
  it('imports only delivery-safe modules', () => {
    const imports =
      (Reflect.getMetadata(MODULE_METADATA.IMPORTS, TerminalDeliveryModule) as unknown[]) ?? [];

    expect(imports).toEqual(expect.arrayContaining([EventsCoreModule, ProcessExecutorModule]));
    expect(imports).not.toEqual(
      expect.arrayContaining([
        TerminalModule,
        PtyService,
        TerminalGateway,
        TerminalSessionRegistry,
      ]),
    );
  });

  it('TerminalModule does not provide TerminalIOService directly', () => {
    const imports =
      (Reflect.getMetadata(MODULE_METADATA.IMPORTS, TerminalModule) as unknown[]) ?? [];
    const providers =
      (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, TerminalModule) as unknown[]) ?? [];
    const exports =
      (Reflect.getMetadata(MODULE_METADATA.EXPORTS, TerminalModule) as unknown[]) ?? [];

    expect(imports).toEqual(expect.arrayContaining([SessionTerminalRuntimeModule]));
    expect(
      imports.map((entry) => (typeof entry === 'function' ? entry.name : String(entry))),
    ).not.toContain('SessionsModule');
    expect(providers).not.toEqual(expect.arrayContaining([TerminalIOService]));
    expect(exports).toEqual(expect.arrayContaining([TerminalDeliveryModule]));
  });

  it('compiles standalone and resolves delivery providers', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminalDeliveryModule],
    }).compile();

    expect(moduleRef.get(TerminalIOService)).toBeInstanceOf(TerminalIOService);
    expect(moduleRef.get(HumanPromptStateService)).toBeInstanceOf(HumanPromptStateService);
    expect(moduleRef.get(HumanPromptInputService)).toBeInstanceOf(HumanPromptInputService);
    expect(moduleRef.get(GuestDeliveryService)).toBeInstanceOf(GuestDeliveryService);
    expect(moduleRef.get(TerminalDeliveryFacade)).toBeInstanceOf(TerminalDeliveryFacade);

    await moduleRef.close();
  });

  it('TerminalModule re-exports the same TerminalIOService singleton from TerminalDeliveryModule', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminalModule],
    }).compile();

    const fromTerminalModule = moduleRef.get(TerminalIOService);
    const fromDeliveryModule = moduleRef.select(TerminalDeliveryModule).get(TerminalIOService);

    expect(fromTerminalModule).toBe(fromDeliveryModule);

    await moduleRef.close();
  });

  it('downstream importers of TerminalModule can resolve terminal delivery providers', async () => {
    @Module({
      imports: [TerminalModule],
    })
    class DownstreamModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [DownstreamModule],
    }).compile();

    expect(moduleRef.get(TerminalIOService)).toBeInstanceOf(TerminalIOService);
    expect(moduleRef.get(HumanPromptInputService)).toBeInstanceOf(HumanPromptInputService);
    expect(moduleRef.get(GuestDeliveryService)).toBeInstanceOf(GuestDeliveryService);
    expect(moduleRef.get(TerminalDeliveryFacade)).toBeInstanceOf(TerminalDeliveryFacade);

    await moduleRef.close();
  });
});
