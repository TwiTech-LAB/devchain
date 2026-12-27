/**
 * Live data for the changes read. Names come from current rows, because the
 * journal holds IDs only. An ID without a row in the project is absent from the result.
 */
export abstract class ProjectChangeLookup {
  /** Labels of every status of the project, by status ID. */
  abstract statusLabels(projectId: string): Promise<ReadonlyMap<string, string>>;
  abstract epicTitles(
    projectId: string,
    epicIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  abstract agentNames(
    projectId: string,
    agentIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  /** The IDs that belong to an existing row of another project. */
  abstract foreignIds(projectId: string, ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Whether the track exists now. */
  abstract hasTrack(projectId: string, trackId: string): Promise<boolean>;
}
