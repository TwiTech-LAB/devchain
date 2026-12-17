import { HostApiKeyModule } from '../remotes/host/host-api-key.module';
import { Module } from '@nestjs/common';
import { ExternalIntegrationsModule } from '../external-integrations/external-integrations.module';
import { ProjectsModule } from '../projects/projects.module';
import { QuestionsModule } from '../questions/questions.module';
import { SessionsModule } from '../sessions/sessions.module';
import { OperatorWorkspacePolicy } from './operator-workspace-policy';
import { OperatorWorkspaceReader } from './operator-workspace-resources';

@Module({
  imports: [
    HostApiKeyModule,
    ExternalIntegrationsModule,
    ProjectsModule,
    QuestionsModule,
    SessionsModule,
  ],
  providers: [OperatorWorkspacePolicy, OperatorWorkspaceReader],
  exports: [HostApiKeyModule, OperatorWorkspacePolicy, OperatorWorkspaceReader],
})
export class OperatorWorkspaceModule {}
