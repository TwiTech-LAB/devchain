import { Module } from '@nestjs/common';
import { ProjectChangeJournal } from './project-change-journal';
import { ProjectQuietNotices } from './project-quiet-notices';

/**
 * Leaf module. It imports no other module, so every module that changes project
 * state can append to the one shared journal without a cycle.
 */
@Module({
  providers: [ProjectChangeJournal, ProjectQuietNotices],
  exports: [ProjectChangeJournal],
})
export class ProjectChangesModule {}
