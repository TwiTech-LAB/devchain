import { ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError, ProjectRemoteError } from '../../../common/errors/error-types';
import { ProjectChangeLookup } from '../../project-changes/project-change-lookup';
import {
  ProjectChangesReadService,
  type ProjectChangesQuery,
  type ProjectChangesResult,
} from '../../project-changes/project-changes-read.service';
import {
  STORAGE_SERVICE,
  type AgentStorage,
  type EpicStorage,
  type ProjectStorage,
  type StatusStorage,
  type TrackStorage,
} from '../../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';

type LookupStorage = Pick<ProjectStorage, 'listForeignIds'> &
  Pick<StatusStorage, 'listProjectStatusSummaries'> &
  Pick<EpicStorage, 'listEpicTitles'> &
  Pick<AgentStorage, 'listProjectAgentRoster'> &
  Pick<TrackStorage, 'listTracks'>;

@Injectable()
export class StoredProjectChangeLookup extends ProjectChangeLookup {
  constructor(@Inject(STORAGE_SERVICE) private readonly storage: LookupStorage) {
    super();
  }

  async statusLabels(projectId: string): Promise<ReadonlyMap<string, string>> {
    const statuses = await this.storage.listProjectStatusSummaries(projectId);
    return new Map(statuses.map(({ id, label }) => [id, label]));
  }

  async epicTitles(
    projectId: string,
    epicIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const epics = await this.storage.listEpicTitles(projectId, epicIds);
    return new Map(epics.map(({ id, title }) => [id, title]));
  }

  async agentNames(
    projectId: string,
    agentIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const wanted = new Set(agentIds);
    const roster = await this.storage.listProjectAgentRoster([projectId], 'all');
    return new Map(roster.filter(({ id }) => wanted.has(id)).map(({ id, name }) => [id, name]));
  }

  async foreignIds(projectId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
    return new Set(await this.storage.listForeignIds(projectId, ids));
  }

  async hasTrack(projectId: string, trackId: string): Promise<boolean> {
    return (await this.storage.listTracks(projectId)).some(({ id }) => id === trackId);
  }
}

/** Reads the changes of a project on the instance that owns it. */
@Injectable()
export class ProjectChangesService {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<ProjectStorage, 'getProject' | 'isProjectAbandoned'>,
    private readonly gate: ProjectWriteGate,
    private readonly changes: ProjectChangesReadService,
  ) {}

  async read(projectId: string, query: ProjectChangesQuery): Promise<ProjectChangesResult> {
    await this.storage.getProject(projectId);
    // The rows of a copy never reach the journal. Without these checks a copy would answer
    // `unchanged` while the project changes on its owner.
    if (await this.storage.isProjectAbandoned(projectId)) {
      throw new NotFoundError('Project', projectId);
    }
    const remote = this.gate.getRemoteOwner(projectId);
    if (remote && ROUTED_BINDING_STATES.has(remote.state)) {
      throw new ProjectRemoteError(projectId, remote.remoteId, remote.remoteName);
    }
    return this.changes.read(projectId, query);
  }
}
