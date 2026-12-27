import { SessionUsageCoordinator } from '../../session-usage/session-usage-coordinator';
import { ProjectWriteGate, type UsageHandoff } from '../../storage/write-gate/project-write-gate';
import { Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { CONTROL_TIMEOUT_MS } from '../contract/host-routes';
import { SessionsService } from '../../sessions/services/sessions.service';

const logger = createLogger('ProjectSessionsStopper');

/** Stops every running session of a project's agents before a remote handoff. */
@Injectable()
export class ProjectSessionsStopper {
  constructor(
    private readonly sessions: SessionsService,
    private readonly gate: ProjectWriteGate,
    private readonly usage: SessionUsageCoordinator,
  ) {}

  async stop(projectId: string): Promise<number> {
    const deadline = Date.now() + CONTROL_TIMEOUT_MS - 3000;
    return this.gate.withUsageHandoff(projectId, async (admission) => {
      // Leave two seconds for the final seal and one for the HTTP response.
      // An unconfirmed terminal stop must fail handoff before any snapshot.
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Project session stop exceeded its handoff budget')),
          CONTROL_TIMEOUT_MS - 1000,
        );
        timer.unref();
      });
      try {
        return await Promise.race([this.stopAndDrain(admission, deadline), timeout]);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private async stopAndDrain(admission: UsageHandoff, deadline: number): Promise<number> {
    const { projectId } = admission;
    const running = this.sessions.getActiveSessionsForProject(projectId);
    for (const session of running) {
      await this.sessions.terminateSession(
        session.id,
        { source: 'remote-operation', reason: 'user-requested' },
        {
          usageHandoff: admission,
          admit: () => this.gate.assertUsageWritable(projectId, admission),
        },
      );
    }
    await this.usage.drainHandoff(admission, deadline);
    if (running.length > 0)
      logger.info({ projectId, count: running.length }, 'Stopped project sessions');
    return running.length;
  }
}
