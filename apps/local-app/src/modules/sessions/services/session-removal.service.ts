import { Inject, Injectable } from '@nestjs/common';
import { ALL_PROJECT_ROWS } from '../../projects/helpers/project-list-options';
import {
  STORAGE_SERVICE,
  type TrackStorage,
  type TransactionalStorage,
} from '../../storage/interfaces/storage.interface';
import type { TrackScope } from '../../storage/models/track-scope';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { SessionCoordinatorService } from './session-coordinator.service';
import { SessionsMessagePoolService } from './sessions-message-pool.service';
import { SessionsService } from './sessions.service';

@Injectable()
export class SessionRemovalService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<TransactionalStorage, 'listAgentsSync'> &
      Pick<TrackStorage, 'listTrackSessions'>,
    private readonly coordinator: SessionCoordinatorService,
    private readonly sessions: SessionsService,
    private readonly messagePool: SessionsMessagePoolService,
    private readonly gate: ProjectWriteGate,
  ) {}

  async stopForRemoval(projectId: string, scope: TrackScope): Promise<void> {
    this.gate.assertWritable(projectId);
    const agents = this.storage.listAgentsSync(projectId, scope, ALL_PROJECT_ROWS);
    for (const agent of agents.items) {
      this.messagePool.advanceDisableFence(agent.id);
      // An in-flight launch publishes its session before releasing this lock.
      await this.coordinator.withAgentLock(agent.id, async () => {
        for (const session of await this.storage.listTrackSessions(agent.trackId, agent.id)) {
          await this.sessions.terminateSessionUnderLock(
            session.id,
            { source: 'web-api', reason: 'agent-deletion' },
            agent.id,
            () => this.gate.assertWritable(projectId),
          );
        }
      });
      // Discard takes the same non-reentrant lock.
      await this.messagePool.discardPooledMessages(agent.id);
    }
  }
}
