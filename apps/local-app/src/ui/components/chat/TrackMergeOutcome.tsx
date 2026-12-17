import type { TrackDetails, TrackMergeResult } from '@/ui/lib/tracks';

export function trackFilePaths(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file: unknown) => {
    if (typeof file === 'string') return [file];
    if (file && typeof file === 'object' && 'path' in file && typeof file.path === 'string') {
      return [file.path];
    }
    return [];
  });
}

export function TrackFileList({
  files,
  safeToDelete = [],
  label,
}: {
  files: string[];
  safeToDelete?: string[];
  label?: string;
}) {
  if (files.length === 0) return null;
  return (
    <>
      {label && <p className="font-medium">{label}</p>}
      <ul className="list-disc space-y-1 pl-5 text-sm" aria-label={label ?? 'Files'}>
        {[...new Set(files)].map((path) => (
          <li key={path} className="break-all">
            <code>{path}</code>
            {safeToDelete.includes(path) && <span className="ml-2">Safe to delete</span>}
          </li>
        ))}
      </ul>
    </>
  );
}

export function ProtectedTrackFiles({
  files,
  differingEnvFiles,
}: {
  files: string[];
  differingEnvFiles: unknown;
}) {
  return (
    <>
      <TrackFileList files={files} label="Uncommitted files" />
      <TrackFileList
        files={trackFilePaths(differingEnvFiles)}
        label="Environment files that differ from the root or have no root copy"
      />
    </>
  );
}

const gitMessages = {
  preview_unavailable: 'Git could not preview the merge.',
  update_failed: 'Git could not update the track from its base.',
  root_refused: 'Git refused to fast-forward the project root.',
};

function detailText(details: Record<string, unknown> | undefined, field: string) {
  const value = details?.[field];
  return typeof value === 'string' ? value : undefined;
}

export function TrackMergeOutcome({
  result,
  track,
}: {
  result: TrackMergeResult;
  track: TrackDetails;
}) {
  if ('newSha' in result) {
    return (
      <div className="space-y-2 text-sm" role="status">
        <p>
          {result.outcome === 'merged'
            ? `Merged into ${result.baseBranch}.`
            : `${result.baseBranch} already contains the track changes. There’s nothing to merge.`}
        </p>
        {result.removal?.outcome === 'failed' && <p>{result.removal.message}</p>}
      </div>
    );
  }
  const { outcome, details } = result;
  const files = trackFilePaths(result.files ?? details?.files);
  const noOwnerCopy = !track.ownerCopy && (
    <p>This track has no Project Owner copy to receive the conflict brief.</p>
  );
  switch (outcome) {
    case 'dirty':
      return (
        <div className="space-y-2 text-sm">
          {files.length > 0 && (
            <p>Ask the track’s agents to commit the uncommitted files before merging.</p>
          )}
          <ProtectedTrackFiles files={files} differingEnvFiles={details?.differingEnvFiles} />
        </div>
      );
    case 'merge_in_progress':
      return (
        <div className="space-y-2 text-sm">
          <p>The track has an unfinished merge. Finish or abort it before merging into the base.</p>
          <TrackFileList files={files} />
          {track.ownerCopy ? (
            <p>
              The brief asks the Project Owner to continue the merge. Its preview may include files
              you already resolved.
            </p>
          ) : (
            noOwnerCopy
          )}
        </div>
      );
    case 'head_mismatch':
      return (
        <div className="space-y-2 text-sm">
          <p>The track changed. Review its current head before merging.</p>
          {track.headSha && (
            <p className="break-all">
              Current track head <code>{track.headSha}</code>
            </p>
          )}
        </div>
      );
    case 'target_not_checked_out':
      return (
        <p className="text-sm">
          Check out <strong>{detailText(details, 'baseBranch') ?? track.baseBranch}</strong> in the
          project root before merging. The root currently has{' '}
          <strong>{detailText(details, 'rootBranch') ?? 'a detached HEAD'}</strong>.
        </p>
      );
    case 'conflicts':
      return (
        <div className="space-y-2 text-sm">
          <p>The base branch conflicts with the track in these files.</p>
          <TrackFileList files={files} />
          {noOwnerCopy}
        </div>
      );
    case 'untracked_overwrite':
      return (
        <div className="space-y-2 text-sm">
          <p>
            {detailText(details, 'recovery') ?? 'Git could not safely overwrite the listed paths.'}
          </p>
          {detailText(details, 'path') && (
            <p className="break-all">
              Folder <code>{detailText(details, 'path')}</code>
            </p>
          )}
          <TrackFileList
            files={trackFilePaths(details?.files ?? files)}
            safeToDelete={trackFilePaths(details?.devchainFiles)}
          />
        </div>
      );
    case 'preview_unavailable':
    case 'update_failed':
    case 'root_refused': {
      const stderr = detailText(details, 'stderr');
      const rootEdits =
        outcome === 'root_refused' &&
        stderr?.includes('Your local changes to the following files would be overwritten by merge');
      return (
        <div className="space-y-2 text-sm">
          {rootEdits ? (
            <p>
              Merging would overwrite uncommitted changes in the project root on{' '}
              <strong className="break-all">{track.baseBranch}</strong>. Commit or stash those
              changes there, then retry the merge.
            </p>
          ) : (
            <p>{gitMessages[outcome]}</p>
          )}
          <p className="whitespace-pre-wrap break-words">{stderr}</p>
          {detailText(details, 'abortStderr') && (
            <p className="whitespace-pre-wrap break-words">{detailText(details, 'abortStderr')}</p>
          )}
        </div>
      );
    }
  }
}
