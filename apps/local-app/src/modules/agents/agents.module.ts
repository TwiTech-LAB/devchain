import { Module } from '@nestjs/common';
import { AgentsController } from './controllers/agents.controller';
import { StorageModule } from '../storage/storage.module';
import { SessionsModule } from '../sessions/sessions.module';
import { TeamsModule } from '../teams/teams.module';

@Module({
  imports: [StorageModule, SessionsModule, TeamsModule],
  controllers: [AgentsController],
})
export class AgentsModule {}
