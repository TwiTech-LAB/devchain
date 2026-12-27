import { FileSyncModule } from '../file-sync/file-sync.module';
import { WORKTREE_ON_VM, WorktreeAdmissionService } from './worktree-admission.service';
import { HostWorktreesController } from './host-worktrees.controller';
import { Module } from '@nestjs/common';
import { ProjectChangesModule } from '../project-changes/project-changes.module';
import { StorageModule } from '../storage/storage.module';
import { TeamsStore } from '../teams/storage/teams.store';
import { ProcessExecutorModule } from '../terminal/services/process-executor/process-executor.module';
import { ProjectGitMutex } from './project-git-mutex';
import { WorktreeGitRunner } from './worktree-git-runner';
import { WorktreesService } from './worktrees.service';
import { getEnvConfig } from '../../common/config/env.config';
import { isClaimedHost } from '../remotes/host-api-key';

@Module({
  imports: [StorageModule, ProjectChangesModule, ProcessExecutorModule, FileSyncModule],
  controllers: [HostWorktreesController],
  providers: [
    WorktreeAdmissionService,
    {
      provide: WORKTREE_ON_VM,
      useFactory: () => {
        const etcDir = getEnvConfig().DEVCHAIN_HOST_ETC_DIR;
        return () => isClaimedHost(etcDir);
      },
    },
    TeamsStore,
    ProjectGitMutex,
    WorktreeGitRunner,
    WorktreesService,
  ],
  exports: [WorktreeAdmissionService, ProjectGitMutex, WorktreeGitRunner, WorktreesService],
})
export class WorktreesModule {}
