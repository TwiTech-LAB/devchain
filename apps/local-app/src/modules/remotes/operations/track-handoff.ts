import { Inject, Injectable } from '@nestjs/common';
import { STORAGE_SERVICE, type TrackStorage } from '../../storage/interfaces/storage.interface';
import { TeamsStore } from '../../teams/storage/teams.store';
import { WorktreesService } from '../../worktrees/worktrees.service';
import type { RemoteOperationStepRun } from './remote-operation.types';
import type { MaterializedTrackCheckouts } from '../../worktrees/host-worktrees.dto';

export async function releaseTracks(
  { details, progress }: RemoteOperationStepRun,
  release: () => Promise<void>,
): Promise<void> {
  if (details.tracksReleased) return;
  await release();
  await progress({ tracksReleased: true }, { durable: true });
}

/** The track fields that a Connect and a Disconnect keep in `operation.details`. */
export interface TrackHandoffDetails {
  hasTracks?: boolean;
  tracksReleased?: boolean;
  trackWarnings?: string[];
}

function warningLines(warnings: MaterializedTrackCheckouts['warnings']): string[] {
  return warnings.map(({ name, reason }) => `${name}: ${reason}`);
}

export async function buildTracks(
  details: Pick<TrackHandoffDetails, 'trackWarnings'>,
  build: () => Promise<MaterializedTrackCheckouts>,
): Promise<void> {
  try {
    const { warnings } = await build();
    if (warnings.length) details.trackWarnings = warningLines(warnings);
  } catch (error) {
    // Ownership has already moved. Restore can retry the checkout independently.
    details.trackWarnings = [error instanceof Error ? error.message : String(error)];
  }
}

export interface TrackLoss {
  trackWork?: string[];
  incompleteTracks?: Array<{ name: string; reason: string }>;
}

@Injectable()
export class TrackHandoff {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: TrackStorage,
    private readonly teams: TeamsStore,
    private readonly worktrees: WorktreesService,
  ) {}

  async releaseHome(projectId: string, connectingRemoteId: string): Promise<void> {
    await this.worktrees.releaseTrackCheckouts(projectId, undefined, connectingRemoteId);
  }

  async recover(
    projectId: string,
    vm?: {
      hasActiveTracks: () => Promise<boolean>;
      build: () => Promise<MaterializedTrackCheckouts>;
    },
  ): Promise<string[]> {
    try {
      // A VM track may have been created after the last live sync.
      const active = (await this.storage.listTracks(projectId)).some(
        (track) => track.status === 'active',
      );
      if (!active && !(await vm?.hasActiveTracks())) return [];
      const { warnings } = vm
        ? await vm.build()
        : await this.worktrees.materializeTrackCheckouts(projectId, undefined, true);
      return warningLines(warnings);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return [`Track recovery failed. ${reason} Use Restore in Chat for any missing checkout.`];
    }
  }

  async buildHome(
    projectId: string,
    details: Pick<TrackHandoffDetails, 'trackWarnings'> & { forcedLoss?: TrackLoss },
  ): Promise<void> {
    const tracks = await this.storage.listTracks(projectId);
    if (!tracks.length) return;
    if (details.forcedLoss) {
      // The live mirror contains track records but no teams created on the VM.
      const { items } = await this.teams.listTeams(projectId, 'all');
      const complete = new Set(items.map((team) => team.trackId));
      const incomplete = tracks.filter((track) => !complete.has(track.id));
      details.forcedLoss.trackWork = tracks.map((track) => track.name);
      details.forcedLoss.incompleteTracks = incomplete.map(({ name }) => ({
        name,
        reason: 'incomplete after a forced Disconnect',
      }));
      for (const track of incomplete) {
        if (track.status !== 'failed')
          await this.storage.updateTrack(track.id, { status: 'failed' });
      }
    }
    await buildTracks(details, () => this.worktrees.materializeTrackCheckouts(projectId));
  }
}
