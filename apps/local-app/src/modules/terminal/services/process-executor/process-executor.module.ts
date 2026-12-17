import { Module } from '@nestjs/common';
import { ProcessExecutor } from './process-executor.port';
import { ChildProcessExecutor } from './child-process-executor';
import { PtyExecutor } from './pty-executor';
import { RoutingProcessExecutor } from './routing-process-executor';
import { TmuxControlProcess } from './tmux-control-process';

@Module({
  providers: [
    ChildProcessExecutor,
    TmuxControlProcess,
    PtyExecutor,
    {
      provide: ProcessExecutor,
      useClass: RoutingProcessExecutor,
    },
  ],
  exports: [ProcessExecutor, TmuxControlProcess],
})
export class ProcessExecutorModule {}
