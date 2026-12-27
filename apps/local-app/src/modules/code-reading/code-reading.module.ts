import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module';
import { WorktreesModule } from '../worktrees/worktrees.module';
import { CodeReadingController } from './code-reading.controller';
import { CodeReadingService } from './code-reading.service';
import { CodeRegexMatchers } from './code-regex-matcher';

@Module({
  imports: [StorageModule, WorktreesModule],
  controllers: [CodeReadingController],
  providers: [CodeReadingService, CodeRegexMatchers],
  exports: [CodeReadingService],
})
export class CodeReadingModule {}
