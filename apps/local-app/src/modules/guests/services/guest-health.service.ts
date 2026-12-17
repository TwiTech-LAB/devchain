import { Injectable, Inject, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createLogger } from '../../../common/logging/logger';
import { STORAGE_SERVICE, GuestStorage } from '../../storage/interfaces/storage.interface';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { EventsService } from '../../events/services/events.service';
import { GuestsService, publishGuestRetirement } from './guests.service';
import { Guest } from '../../storage/models/domain.models';
import { GUEST_HEALTH_CHECK_INTERVAL_MS } from '../constants';

const logger = createLogger('GuestHealthService');

@Injectable()
export class GuestHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly healthCheckIntervals = new Map<string, NodeJS.Timeout>();
  private readonly checking = new Set<string>();

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: GuestStorage,
    private readonly terminalIO: TerminalIOService,
    private readonly eventsService: EventsService,
    private readonly guestsService: GuestsService,
    @Optional() private readonly gate?: ProjectWriteGate,
  ) {
    logger.info('GuestHealthService initialized');
  }

  private closed = false;

  async onModuleInit(): Promise<void> {
    this.guestsService.setHealthServiceRef(this);
    // Sandbox cleanup can remove guests before their timers are restored.
    await this.guestsService.initializeAndCleanup();
    await this.resumeMonitoringForExistingGuests();
  }

  onModuleDestroy(): void {
    this.closed = true;
    for (const interval of this.healthCheckIntervals.values()) clearInterval(interval);
    this.healthCheckIntervals.clear();
  }

  private async resumeMonitoringForExistingGuests(): Promise<void> {
    try {
      const guests = await this.storage.listAllGuests();
      for (const guest of guests) {
        // Install the timer before probing so transient errors and blocked projects retry.
        this.startMonitoring(guest);
        await this.checkGuestHealth(guest);
      }
    } catch {
      logger.error('Failed to resume guest monitoring');
    }
  }

  startMonitoring(guest: Guest): void {
    if (this.closed) return;
    this.stopMonitoring(guest.id);
    const interval = setInterval(
      () => void this.checkGuestHealth(guest),
      GUEST_HEALTH_CHECK_INTERVAL_MS,
    );
    this.healthCheckIntervals.set(guest.id, interval);
  }

  stopMonitoring(guestId: string): void {
    const interval = this.healthCheckIntervals.get(guestId);
    if (interval) clearInterval(interval);
    this.healthCheckIntervals.delete(guestId);
  }

  private async checkGuestHealth(guest: Guest): Promise<void> {
    const { id, projectId, tmuxSessionId } = guest;
    const timer = this.healthCheckIntervals.get(id);
    if (!timer || this.checking.has(id)) return;
    const current = () =>
      this.healthCheckIntervals.get(id) === timer &&
      (!this.gate || this.gate.isWritable(projectId));
    this.checking.add(id);
    try {
      if (!current()) return;
      const registration = await this.storage.getGuestRegistration(id);
      if (!current()) return;
      if (!registration) {
        // The guest can have been deleted with its project, outside this monitor.
        this.stopMonitoring(id);
        return;
      }
      if (
        registration.guest.id !== id ||
        registration.guest.projectId !== projectId ||
        registration.guest.tmuxSessionId !== tmuxSessionId
      )
        return;
      const observation = await this.terminalIO.probeGuestSession({ name: tmuxSessionId });
      if (!current() || observation.kind === 'unavailable') return;
      // A live name cannot supply missing registration history.
      if (observation.kind === 'present' && !registration.sessionIdentity) return;
      const change =
        observation.kind === 'present' &&
        observation.sessionIdentity === registration.sessionIdentity
          ? 'refresh'
          : 'retire';
      const committed = await this.storage.applyGuestHealth(registration, change);
      if (committed && change === 'retire') {
        this.stopMonitoring(id);
        await publishGuestRetirement(this.eventsService, registration.guest, 'tmux_session_died');
      }
    } catch {
      logger.warn('Guest health check failed. The next interval will retry.');
    } finally {
      this.checking.delete(id);
    }
  }
}
