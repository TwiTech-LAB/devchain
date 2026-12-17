import { Injectable, Inject, OnModuleInit } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { ValidationError, ConflictError } from '../../../common/errors/error-types';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type GuestStorage,
  type ProjectStorage,
} from '../../storage/interfaces/storage.interface';
import { TerminalIOService } from '../../terminal/services/terminal-io/terminal-io.service';
import { EventsService } from '../../events/services/events.service';
import type { GuestUnregisteredEventPayload } from '../../events/catalog/guest.unregistered';
import { RegisterGuestDto, RegisterGuestResultDto } from '../dtos/guest.dto';
import { GUEST_SANDBOX_PROJECT_NAME, GUEST_SANDBOX_ROOT_PATH } from '../constants';
import { Guest } from '../../storage/models/domain.models';

const logger = createLogger('GuestsService');

interface GuestMonitor {
  startMonitoring(guest: Guest): void;
  stopMonitoring(id: string): void;
}

export async function publishGuestRetirement(
  events: EventsService,
  guest: Guest,
  reason: GuestUnregisteredEventPayload['reason'],
) {
  try {
    await events.publish('guest.unregistered', {
      guestId: guest.id,
      projectId: guest.projectId,
      name: guest.name,
      tmuxSessionId: guest.tmuxSessionId,
      reason,
    });
  } catch {
    // The old registration is already gone. A retry must not repeat its retirement.
    logger.error('Failed to publish guest retirement');
  }
}

@Injectable()
export class GuestsService implements OnModuleInit {
  private guestHealthServiceRef?: GuestMonitor;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: AgentStorage & GuestStorage & ProjectStorage,
    private readonly terminalIO: TerminalIOService,
    private readonly eventsService: EventsService,
  ) {
    logger.info('GuestsService initialized');
  }

  /**
   * Set reference to GuestHealthService (to avoid circular dependency)
   */
  setHealthServiceRef(healthService: GuestMonitor): void {
    this.guestHealthServiceRef = healthService;
  }

  /**
   * On module init, we do nothing here.
   * Startup sequence is coordinated by GuestHealthService.onModuleInit which:
   * 1. Registers itself with GuestsService
   * 2. Calls initializeAndCleanup() to clean sandbox
   * 3. Resumes health monitoring for remaining guests
   * This ensures deterministic ordering: cleanup before monitoring.
   */
  async onModuleInit(): Promise<void> {
    // Startup is coordinated by GuestHealthService - see initializeAndCleanup()
  }

  /**
   * Initialize guests module: clean up sandbox from previous run.
   * Called by GuestHealthService during startup to ensure ordering.
   */
  async initializeAndCleanup(): Promise<void> {
    logger.info('GuestsService.initializeAndCleanup: cleaning up sandbox from previous run');
    await this.cleanupSandbox();
  }

  /**
   * Clean up the sandbox project if it exists
   */
  async cleanupSandbox(): Promise<void> {
    try {
      const sandboxProject = await this.storage.getProjectByRootPath(GUEST_SANDBOX_ROOT_PATH);
      if (sandboxProject) {
        logger.info({ projectId: sandboxProject.id }, 'Deleting sandbox project from previous run');
        await this.storage.deleteProject(sandboxProject.id);
      }
    } catch {
      logger.warn('Failed to clean up guest sandbox project');
    }
  }

  /**
   * Get or create the sandbox project for guests without a matching project
   */
  async getOrCreateSandboxProject(): Promise<{ id: string; name: string }> {
    // Check if sandbox already exists
    const existing = await this.storage.getProjectByRootPath(GUEST_SANDBOX_ROOT_PATH);
    if (existing) {
      return { id: existing.id, name: existing.name };
    }

    // Create sandbox project
    const project = await this.storage.createProject({
      name: GUEST_SANDBOX_PROJECT_NAME,
      description: 'Ephemeral project for guest agents without a matching project directory',
      rootPath: GUEST_SANDBOX_ROOT_PATH,
      isTemplate: false,
    });

    logger.info({ projectId: project.id }, 'Created sandbox project');
    return { id: project.id, name: project.name };
  }

  /**
   * Register a new guest agent
   */
  async register(dto: RegisterGuestDto): Promise<RegisterGuestResultDto> {
    const { name, tmuxSessionId, description } = dto;

    const target = { name: tmuxSessionId };
    const observe = () =>
      this.terminalIO.getGuestSessionIdentity(target).catch(() => {
        throw new ValidationError('Could not verify the guest tmux session');
      });
    const sessionIdentity = await observe();

    const existingGuest = await this.storage.getGuestByTmuxSessionId(tmuxSessionId);
    const previous = existingGuest
      ? await this.storage.getGuestRegistration(existingGuest.id)
      : undefined;
    if (
      existingGuest &&
      (!previous ||
        previous.guest.id !== existingGuest.id ||
        previous.guest.tmuxSessionId !== tmuxSessionId ||
        previous.guest.projectId !== existingGuest.projectId ||
        previous.sessionIdentity === sessionIdentity)
    ) {
      throw new ConflictError(
        `Tmux session "${tmuxSessionId}" is already registered as guest "${existingGuest.name}"`,
        { tmuxSessionId, existingGuestId: existingGuest.id, existingGuestName: existingGuest.name },
      );
    }

    const cwd = await this.terminalIO.getSessionCwd(target, sessionIdentity).catch(() => null);
    if (!cwd) {
      throw new ValidationError(
        `Could not determine working directory for tmux session "${tmuxSessionId}"`,
        { tmuxSessionId },
      );
    }

    const matchingProject = await this.storage.findProjectContainingPath(cwd);
    const { id: projectId, name: projectName } =
      matchingProject ?? (await this.getOrCreateSandboxProject());
    const isSandbox = !matchingProject;

    await this.validateNameAvailability(projectId, name, previous?.guest.id);

    // Project selection and duplicate checks can span a tmux restart.
    if ((await observe()) !== sessionIdentity)
      throw new ValidationError('Guest tmux session changed during registration');
    const now = new Date().toISOString();
    const guest = await this.storage.createGuest(
      {
        projectId,
        name,
        description: description ?? null,
        tmuxSessionId,
        lastSeenAt: now,
      },
      sessionIdentity,
      previous ?? undefined,
    );

    if (previous) this.guestHealthServiceRef?.stopMonitoring(previous.guest.id);
    this.guestHealthServiceRef?.startMonitoring(guest);
    if (previous)
      await publishGuestRetirement(
        this.eventsService,
        previous.guest,
        previous.sessionIdentity ? 'tmux_session_died' : 'manual',
      );

    await this.eventsService.publish('guest.registered', {
      guestId: guest.id,
      projectId,
      name,
      tmuxSessionId,
      isSandbox,
    });

    return {
      guestId: guest.id,
      projectId,
      projectName,
      isSandbox,
    };
  }

  /**
   * Validate that the name is not already used by an agent or guest in the project
   */
  private async validateNameAvailability(
    projectId: string,
    name: string,
    replacedId?: string,
  ): Promise<void> {
    if (await this.storage.hasAgentName(projectId, name, 'all')) {
      throw new ConflictError(`Name "${name}" is already used by an agent in this project`, {
        projectId,
        name,
      });
    }

    // Check for existing guest with same name (case-insensitive)
    const existingGuest = await this.storage.getGuestByName(projectId, name);
    if (existingGuest && existingGuest.id !== replacedId) {
      throw new ConflictError(`Name "${name}" is already used by a guest in this project`, {
        projectId,
        name,
        existingGuestId: existingGuest.id,
      });
    }
  }

  /**
   * Get a guest by ID
   */
  async getGuest(guestId: string): Promise<Guest> {
    return this.storage.getGuest(guestId);
  }

  /**
   * List all guests in a project
   */
  async listGuests(projectId: string): Promise<Guest[]> {
    return this.storage.listGuests(projectId);
  }

  /**
   * List all guests across all projects
   */
  async listAllGuests(): Promise<Guest[]> {
    return this.storage.listAllGuests();
  }

  /**
   * Delete a guest
   */
  async deleteGuest(guestId: string): Promise<void> {
    await this.storage.deleteGuest(guestId);
  }

  /**
   * Update guest last seen timestamp
   */
  async updateGuestLastSeen(guestId: string): Promise<Guest> {
    const now = new Date().toISOString();
    return this.storage.updateGuestLastSeen(guestId, now);
  }
}
