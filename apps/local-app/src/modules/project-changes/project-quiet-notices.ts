import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ProjectChangeJournal, QUIET_TICK_MS } from './project-change-journal';

/** The one timer that makes the journal state a long silence. */
@Injectable()
export class ProjectQuietNotices implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;

  constructor(private readonly journal: ProjectChangeJournal) {}

  onModuleInit(): void {
    this.timer = setInterval(() => this.journal.appendQuietNotices(), QUIET_TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }
}
