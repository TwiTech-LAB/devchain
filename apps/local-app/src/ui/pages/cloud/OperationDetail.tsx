import { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Circle, Loader2, Minus, X } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import { cn } from '@/ui/lib/utils';
import { isHostInstallRetryFormCode } from '@/ui/hooks/useRemoteOperations';
import type {
  FolderNeed,
  ProviderAuthGenerationView,
  RemoteOperationDto,
  SshCredentials,
} from './lib/remote-vm-contracts';
import type { TrackLoss } from '@/modules/remotes/operations/track-handoff';
import type { DetachDetails } from '@/modules/remotes/operations/detach.operation';
import type { KeptLoginCopy } from '@/modules/provider-auth/provider-auth.dto';
import type { FinalLoginPullDetails } from '@/modules/remotes/operations/final-login-pull';
import type { UpdateLoginsDetails } from '@/modules/remotes/operations/update-logins.operation';
import type { UnsavedLogin } from '@/modules/provider-auth/provider-auth.dto';
import type { ForceSyncOperationDetails } from '@/modules/remotes/operations/force-sync.operation';
import { forceSyncCopyBlocksCancel } from '@/modules/remotes/operations/force-sync-cancellation';
import type { ShareFolderOperationDetails } from '@/modules/remotes/operations/share-folder.operation';
import type { DockerTransferDetails } from '@/modules/remotes/docker/docker-plan.dto';
import type { DockerCopyBackResult } from '@/modules/remotes/docker/docker-copy-back.dto';
import type { TranscriptTransferDetails } from '@/modules/remotes/transcripts/transcript-transfer.dto';
import {
  CONFLICT_BASELINE_MAX,
  ConflictReportSchema,
  RemoteNeedSchema,
} from '@/modules/file-sync/file-sync.dto';
import {
  errorFirstLine,
  kindWords,
  shareOperationText,
  projectRecovery,
  stepProgress,
} from './remote-status';
import { type StatusTone } from '@/ui/lib/status-tone';
import { StatusChip } from './StatusChip';
import {
  FileSyncLossItems,
  folderLabel,
  formatBytes,
  formatDuration,
  readFolderProgress,
} from './file-sync-display';
import { HostInstallRetryForm } from './SshCredentialForms';
import { loginName, noLoginOnVmText, providerName } from './login-choices';
import { isSharedVmGuardedKind } from '@/modules/remotes/dtos/shared-vm.dto';
import { VmPorts } from './VmPorts';

type Step = RemoteOperationDto['steps'][number];

/** Names for the VMs and projects an operation targets; ids show where a name is missing. */
export interface ActivityNames {
  remotes: ReadonlyMap<string, string>;
  projects: ReadonlyMap<string, string>;
  /** This PC's home folder; shared folder paths under it show as `~/…`. */
  homePath?: string | null;
}

/** What the page does for the buttons of an operation's detail. */
export interface ActivityActions {
  retry: (operation: RemoteOperationDto, ssh?: SshCredentials) => void;
  cancel: (operation: RemoteOperationDto, ssh?: SshCredentials) => void;
  reauth: (operation: RemoteOperationDto, providers: string[]) => void;
  openLogin: (generation: ProviderAuthGenerationView) => void;
  disconnectInstead: (operation: RemoteOperationDto) => void;
  forceDisconnect: (operation: RemoteOperationDto) => void;
  /** Absent while the page cannot open Chat. */
  openChat?: (projectId: string) => void;
  /** Absent until the page can preselect a VM in Connect. */
  connectProject?: (remoteId: string) => void;
}

/** Steps that wait for a sync and report per-folder progress while they run. */
const FILE_SYNC_WAIT_STEPS = new Set(['file_sync_initial', 'file_sync_final', 'force_copy']);

/** Steps whose `details.docker` bytes advance: the transfer and the bind restores. */
const DOCKER_TRANSFER_STEPS = new Set(['docker_push', 'docker_create_host', 'docker_copy_home']);

/**
 * "<Kind> · <target>", the target being the project or else the VM. A folder
 * share names its folder instead: "Sharing ~/data with vm-01".
 */
export function operationTitle(operation: RemoteOperationDto, names: ActivityNames): string {
  const vm = names.remotes.get(operation.remoteId) ?? operation.remoteId;
  const share = shareOperationText(operation, vm, names.homePath);
  if (share) return share;
  const target = operation.projectId
    ? (names.projects.get(operation.projectId) ?? operation.projectId)
    : vm;
  return `${kindWords(operation).title} · ${target}`;
}

const STATE_CHIPS: Record<RemoteOperationDto['state'], { label: string; tone: StatusTone }> = {
  running: { label: 'Running', tone: 'running' },
  failed: { label: 'Stopped', tone: 'error' },
  done: { label: 'Done', tone: 'ok' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export function OperationStateChip({ state }: { state: RemoteOperationDto['state'] }) {
  const chip = STATE_CHIPS[state];
  return <StatusChip tone={chip.tone}>{chip.label}</StatusChip>;
}

function formatTime(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? '—' : new Date(parsed).toLocaleString();
}

/** A `reset_vm` step carries its project id in the label; show the name instead. */
function stepLabel(operation: RemoteOperationDto, step: Step, names: ActivityNames): string {
  if (operation.kind === 'disconnect_all') {
    const index = /^disconnect:(\d+)$/.exec(step.id)?.[1];
    const projects = operation.details.projects as Array<{ projectId: string }> | undefined;
    const projectId = index === undefined ? undefined : projects?.[Number(index)]?.projectId;
    return projectId ? `Disconnect ${names.projects.get(projectId) ?? projectId}` : step.label;
  }
  if (operation.kind !== 'reset_vm') return step.label;
  const projectId = /^(?:attach|detach):([^:]+):/.exec(step.id)?.[1];
  const name = projectId ? names.projects.get(projectId) : undefined;
  return projectId && name ? step.label.replace(projectId, name) : step.label;
}

const STEP_ICONS: Record<Step['state'], typeof Check> = {
  done: Check,
  running: Loader2,
  failed: X,
  pending: Circle,
  skipped: Minus,
};

function StepRow({
  operation,
  step,
  names,
  children,
}: {
  operation: RemoteOperationDto;
  step: Step;
  names: ActivityNames;
  children?: React.ReactNode;
}) {
  const Icon = STEP_ICONS[step.state];
  return (
    <li data-state={step.state} className="space-y-1">
      <div className="flex items-start gap-2">
        <Icon
          aria-hidden="true"
          className={cn(
            'mt-0.5 h-4 w-4 shrink-0',
            step.state === 'running' && 'animate-spin text-primary',
            step.state === 'done' && 'text-status-ok',
            step.state === 'failed' && 'text-destructive',
            (step.state === 'pending' || step.state === 'skipped') && 'text-muted-foreground',
          )}
        />
        <span
          className={cn(
            'min-w-0 break-words',
            step.state === 'pending' && 'text-muted-foreground',
            step.state === 'skipped' && 'text-muted-foreground line-through',
          )}
        >
          {stepLabel(operation, step, names)}
          <span className="sr-only"> — {step.state}</span>
        </span>
      </div>
      {children}
    </li>
  );
}

/** Live numbers of the running step: file-sync folders and Docker bytes. */
function LiveStepDetails({ operation, step }: { operation: RemoteOperationDto; step: Step }) {
  if (step.state !== 'running') return null;
  const progress = readFolderProgress(operation.details);
  const docker = operation.details.docker as Partial<DockerTransferDetails> | undefined;
  const bytesDone = typeof docker?.bytesDone === 'number' ? docker.bytesDone : null;
  const bytesTotal = typeof docker?.bytesTotal === 'number' ? docker.bytesTotal : null;
  return (
    <>
      {FILE_SYNC_WAIT_STEPS.has(step.id) && progress.length > 0 && (
        <ul aria-label={`${step.label} progress`} className="pl-6 text-muted-foreground">
          {progress.map(([id, folder]) => (
            <li key={id}>
              {folderLabel(id)}: {Math.floor(folder.completion)}% ({folder.needItems} items,{' '}
              {formatBytes(folder.needBytes)} left)
            </li>
          ))}
        </ul>
      )}
      {DOCKER_TRANSFER_STEPS.has(step.id) && bytesDone !== null && bytesTotal !== null && (
        <p className="pl-6 text-muted-foreground">
          Docker: {formatBytes(bytesDone)} of {formatBytes(bytesTotal)}
          {docker?.item && ` (${docker.item.name}, ${docker.item.phase})`}
          {typeof docker?.rateBytesPerSecond === 'number' &&
            docker.rateBytesPerSecond > 0 &&
            ` — ${formatBytes(docker.rateBytesPerSecond)}/s`}
          {typeof docker?.etaSeconds === 'number' &&
            ` — about ${formatDuration(Math.max(1, docker.etaSeconds))} left`}
        </p>
      )}
    </>
  );
}

function StepList({ operation, names }: { operation: RemoteOperationDto; names: ActivityNames }) {
  const [showFinished, setShowFinished] = useState(false);
  const finished = operation.steps.filter(
    (step) => step.state === 'done' || step.state === 'skipped',
  );
  const current = operation.steps.filter(
    (step) => step.state === 'running' || step.state === 'failed',
  );
  const pending = operation.steps.filter((step) => step.state === 'pending');
  const doneCount = finished.filter((step) => step.state === 'done').length;
  return (
    <div aria-live="polite" className="space-y-2 text-sm">
      {finished.length > 0 && (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto px-1 py-0.5 text-muted-foreground"
            aria-expanded={showFinished}
            onClick={() => setShowFinished((open) => !open)}
          >
            {showFinished ? (
              <ChevronDown aria-hidden="true" className="mr-1 h-4 w-4" />
            ) : (
              <ChevronRight aria-hidden="true" className="mr-1 h-4 w-4" />
            )}
            {doneCount} {doneCount === 1 ? 'step' : 'steps'} done
          </Button>
          {showFinished && (
            <ol aria-label="Finished steps" className="mt-1 space-y-1">
              {finished.map((step) => (
                <StepRow key={step.id} operation={operation} step={step} names={names} />
              ))}
            </ol>
          )}
        </div>
      )}
      {current.length > 0 && (
        <ol aria-label="Current step" className="space-y-1 font-medium">
          {current.map((step) => (
            <StepRow key={step.id} operation={operation} step={step} names={names}>
              <LiveStepDetails operation={operation} step={step} />
            </StepRow>
          ))}
        </ol>
      )}
      {pending.length > 0 && (
        <ol aria-label="Pending steps" className="space-y-1">
          {pending.map((step) => (
            <StepRow key={step.id} operation={operation} step={step} names={names} />
          ))}
        </ol>
      )}
    </div>
  );
}

function Note({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div role="note" aria-label={label} className="space-y-1 text-sm">
      <p className="font-medium">{title}</p>
      {children}
    </div>
  );
}

/** A Connect step that copies one file of this PC to the VM; `sent` shows nothing. */
function HomeFileCopyNote({
  label,
  title,
  outcome,
  error,
  notOnPc,
  kept,
}: {
  label: string;
  title: string;
  outcome: unknown;
  error: unknown;
  notOnPc: string;
  kept: string;
}) {
  if (outcome === 'not_set_on_pc') {
    return (
      <Note label={label} title={title}>
        <p className="text-muted-foreground">{notOnPc}</p>
      </Note>
    );
  }
  if (outcome !== 'failed') return null;
  const message = typeof error === 'string' ? error : null;
  // The error message keeps its own punctuation, so it gets a line
  // of its own instead of splicing into the next sentence.
  return (
    <Note label={label} title={title}>
      <p className="text-muted-foreground">The copy failed{message ? `: ${message}` : '.'}</p>
      <p className="text-muted-foreground">{kept}</p>
    </Note>
  );
}

interface FamilyPull {
  pulled?: boolean;
  ambiguous?: string[];
  notStored?: string[];
  /** Older operations saved only the names. */
  unsavedLogins?: Array<UnsavedLogin | string>;
  keptLogins?: Array<{ name: string; reason: 'other-login' | 'no-login' }>;
  families?: Array<{ provider: string; lastWritebackAt: string | null }>;
}

/** What the last login save before the delete did; no line when it did not run. */
function familyPullLines(
  pull: FamilyPull | undefined,
  subject: string,
  vmDeleted: boolean,
): string[] {
  if (pull?.pulled === undefined) return [];
  const notSaved = notSavedLines(pull, vmDeleted);
  if (pull.pulled)
    return notSaved.length > 0
      ? notSaved
      : ['The logins that DevChain manages were saved from the VM first.'];
  const lost = [...(pull.ambiguous ?? []), ...(pull.notStored ?? [])].map(providerName);
  return [
    lost.length > 0
      ? `The newest ${lost.join(' and ')} login of the VM was not saved; ${subject} used the last saved copies.`
      : `The VM could not return its logins, so the newest ones were not saved; ${subject} used the last saved copies.`,
    ...notSaved,
  ];
}

/** A Reset can fail after its delete: a login that was only on the old VM is gone then too. */
function deletedVm({ state, steps }: RemoteOperationDto): boolean {
  return state === 'done' || steps.some((step) => step.id === 'destroy' && step.state === 'done');
}

function notSavedLines(pull: FamilyPull | undefined, vmDeleted: boolean): string[] {
  const logins = (pull?.unsavedLogins ?? []).map((login) =>
    loginName(typeof login === 'string' ? login : login.name),
  );
  const missing = pull?.keptLogins?.filter(({ reason }) => reason === 'no-login') ?? [];
  const onlyOnVm = `Not saved, only on the VM: ${logins.join(', ')}.`;
  return [
    ...(logins.length === 0 ? [] : [vmDeleted ? lostLoginsText(logins) : onlyOnVm]),
    ...new Set(missing.map(({ name }) => noLoginOnVmText(name))),
  ];
}

function lostLoginsText(names: string[]): string {
  return `Not saved, and now lost: ${names.join(', ')}.`;
}

/** What became of the logins that the user saved from the VM, once the operation is over. */
function savedLoginLines({ state, details }: RemoteOperationDto): string[] {
  if (state !== 'done' && state !== 'cancelled') return [];
  const { savedLogins = [], removedLogins = [] } = details as Partial<FinalLoginPullDetails>;
  const kept = (why: KeptLoginCopy['reason']) => {
    const logins = savedLogins.filter(({ reason }) => reason === why);
    return { count: logins.length, names: logins.map(({ name }) => loginName(name)).join(', ') };
  };
  const inUse = kept(undefined);
  const unproven = kept('unproven');
  const deleteFailed = kept('delete-failed');
  const saved = (names: string) => `Saved from the VM as a new login: ${names}.`;
  return [
    ...(inUse.count > 0
      ? [
          `${saved(inUse.names)} ${
            state === 'done'
              ? 'To use it, assign it on the Logins tab.'
              : 'It stays on the Logins tab. If this VM still uses it, do not assign it to another VM.'
          }`,
        ]
      : []),
    ...(unproven.count > 0
      ? [
          `${saved(unproven.names)} ${
            unproven.count === 1
              ? 'The saved copy stays on the Logins tab, because DevChain cannot prove that the VM still has this login. Do not assign it to another VM while this VM uses it. Delete it if you do not need it.'
              : 'The saved copies stay on the Logins tab, because DevChain cannot prove that the VM still has these logins. Do not assign them to another VM while this VM uses them. Delete them if you do not need them.'
          }`,
        ]
      : []),
    ...(removedLogins.length === 1
      ? ['The saved copy was removed. The VM still has this login.']
      : []),
    ...(removedLogins.length > 1
      ? ['The saved copies were removed. The VM still has these logins.']
      : []),
    ...(deleteFailed.count > 0
      ? [
          `DevChain could not remove the saved copy: ${deleteFailed.names}. Delete it on the Logins tab. The VM still has this login.`,
        ]
      : []),
  ];
}

function FamilyPullLines({
  operation,
  subject,
}: {
  operation: RemoteOperationDto;
  subject: string;
}) {
  const familyPull = operation.details.familyPull as FamilyPull | undefined;
  // Two logins of one provider can give the same line.
  const lines = new Set([
    ...familyPullLines(familyPull, subject, deletedVm(operation)),
    ...(familyPull?.families ?? []).map(
      ({ provider, lastWritebackAt }) =>
        `${providerName(provider)} login last saved ${lastWritebackAt ?? 'at an unknown time'}.`,
    ),
  ]);
  return (
    <>
      {[...lines].map((line) => (
        <p key={line}>{line}</p>
      ))}
    </>
  );
}

function PhonesNote({ details }: { details: RemoteOperationDto['details'] }) {
  if (details.phonesKept === 'unreadable') {
    return (
      <Note label="Phones not saved" title="Phones not saved">
        <p>
          DevChain could not read the phones of the old VM. Phones that you un-paired on its page
          can connect to the new VM again. Check Paired devices of this VM.
        </p>
      </Note>
    );
  }
  if (details.phonesKept !== 'saved' || details.phonesNotReadAgain !== true) return null;
  return (
    <Note label="Phones not read again" title="Phones not read again">
      <p>
        The VM did not answer before it was deleted. If you un-paired a phone on its page after the
        reset started, this phone can connect to the new VM again. Check Paired devices of this VM.
      </p>
    </Note>
  );
}

function AlreadyTargetOwners({ count }: { count?: number }) {
  if (!count || count <= 0) return null;
  return (
    <p className="text-muted-foreground">
      {count} {count === 1 ? 'entry already had' : 'entries already had'} the target user or group
      id. Those ids are treated as your user&apos;s ids on both machines.
    </p>
  );
}

function TrackLossItems({ loss }: { loss: TrackLoss }) {
  return (
    <>
      {loss.trackWork?.length ? (
        <li>Uncommitted or unsynced work on {loss.trackWork.join(', ')} may be lost.</li>
      ) : null}
      {loss.incompleteTracks?.map(({ name, reason }) => (
        <li key={name}>
          {name} is {reason}. It has no teams on this PC.
        </li>
      ))}
    </>
  );
}

/** Everything an operation's details report beyond its steps. */
function OperationNotes({
  operation,
  names,
}: {
  operation: RemoteOperationDto;
  names: ActivityNames;
}) {
  const { details, state, kind } = operation;
  const lostLogins = (details as Partial<UpdateLoginsDetails>).lostLogins ?? [];
  // The save of Change logins is about its start; only the steps that end a login name a loss.
  const notSaved =
    kind === 'update_logins'
      ? lostLogins.length > 0
        ? [lostLoginsText(lostLogins.map(loginName))]
        : []
      : notSavedLines(details.familyPull as FamilyPull | undefined, deletedVm(operation));
  const savedLogins = savedLoginLines(operation);
  const loss = !Array.isArray(details.forcedLoss)
    ? (details.forcedLoss as
        | (TrackLoss & {
            mirrorAgeMs?: number | null;
            fileSync?: { folders: FolderNeed[] } | string;
            teamLanes?: string;
            transcripts?: string;
          })
        | undefined)
    : undefined;
  const lossFolders =
    loss?.fileSync && typeof loss.fileSync === 'object' ? loss.fileSync.folders : null;
  const resetLosses = Array.isArray(details.forcedLoss)
    ? (details.forcedLoss as Array<{
        projectId?: string;
        detach?: (TrackLoss & { transcripts?: string }) | null;
      }>)
    : [];
  const trackWarnings = [
    ...((details as DetachDetails).trackWarnings ?? []),
    ...[details.detachDetails, details.attachDetails].flatMap((group) =>
      Object.entries((group ?? {}) as Record<string, Pick<DetachDetails, 'trackWarnings'>>).flatMap(
        ([id, nested]) =>
          (nested.trackWarnings ?? []).map(
            (warning) => `${names.projects.get(id) ?? id}: ${warning}`,
          ),
      ),
    ),
  ];
  const checkWarnings = Array.isArray(details.checkWarnings)
    ? details.checkWarnings.filter((warning): warning is string => typeof warning === 'string')
    : [];
  // Disconnect stores one laneWarning; reset stores laneWarnings per project.
  const laneWarnings = new Set<string>();
  if (typeof details.laneWarning === 'string') {
    laneWarnings.add(details.laneWarning);
  } else if (Array.isArray(details.laneWarnings)) {
    for (const item of details.laneWarnings as unknown[]) {
      if (typeof item === 'object' && item !== null && 'warning' in item) {
        if (typeof item.warning === 'string') laneWarnings.add(item.warning);
      }
    }
  }
  if (typeof details.laneThawWarning === 'string' && details.laneThawWarning)
    laneWarnings.add(details.laneThawWarning);
  const dockerUserWarning =
    typeof details.dockerUserWarning === 'string' ? details.dockerUserWarning : null;
  const transcripts = details.transcripts as TranscriptTransferDetails | undefined;
  const transcriptStep = operation.steps.find(
    (step) => step.id === 'transcripts_push' || step.id === 'transcripts_pull',
  );
  const docker = details.docker as Partial<DockerTransferDetails> | undefined;
  const dockerResult =
    docker?.result &&
    (docker.result.withoutData.length + docker.result.dataOnly.length > 0 ||
      (docker.result.alreadyTargetEntries ?? 0) > 0)
      ? docker.result
      : null;
  const dockerStopSkipped =
    state === 'done' && typeof details.dockerStopSkipped === 'string'
      ? details.dockerStopSkipped
      : null;
  const copyBack =
    state === 'done'
      ? (details.dockerCopyBackResult as Partial<DockerCopyBackResult> | undefined)
      : undefined;
  const copyBackPartial =
    state === 'cancelled' && Array.isArray(details.dockerCopyBackPartial)
      ? details.dockerCopyBackPartial.filter((label): label is string => typeof label === 'string')
      : [];
  const verified = Object.entries(
    (details.verified ?? {}) as Record<string, { ok: boolean; hint: string | null }>,
  );
  const forceSync =
    kind === 'force_sync'
      ? (details.forceSync as Partial<ForceSyncOperationDetails['forceSync']> | undefined)
      : undefined;
  const forceSource = forceSync?.source ?? details.source;
  const share =
    kind === 'share_folder' ? (details as Partial<ShareFolderOperationDetails>) : undefined;
  const vmEdits = RemoteNeedSchema.safeParse(details.vmEdits);
  const conflicts = ConflictReportSchema.safeParse(details.fileSyncConflicts);

  return (
    <div className="space-y-3">
      {kind === 'install_host' && details.mode === 'join' && (
        <VmPorts
          remoteId={operation.remoteId}
          port={
            (typeof details.joinExpiresAt === 'string' || details.claimed === true) &&
            typeof details.port === 'number'
              ? details.port
              : null
          }
          enabled={details.claimed === true && state !== 'cancelled'}
        />
      )}
      {typeof details.signInWarning === 'string' && (
        <Note label="Sign-ins made on the VM" title="Sign-ins made on the VM">
          <p className="text-muted-foreground">{details.signInWarning}</p>
        </Note>
      )}
      {kind === 'force_sync' && (forceSource === 'home' || forceSource === 'vm') && (
        <Note label="Force sync files" title="Force sync files">
          <p>
            Source:{' '}
            {forceSource === 'home'
              ? 'This PC'
              : `The VM (${names.remotes.get(operation.remoteId) ?? operation.remoteId})`}
            .
          </p>
          {forceSync?.backups?.map((backup) => (
            <p key={`${backup.side}:${backup.kind}`}>
              {backup.side === 'home' ? 'This PC' : 'The VM'} · {backup.kind}:{' '}
              <code className="break-all">{backup.path}</code>
            </p>
          ))}
          {forceSync?.replaced && (
            <>
              <p>{forceSync.replaced.count} files replaced or deleted.</p>
              <ul className="list-disc pl-5">
                {forceSync.replaced.sample.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </>
          )}
        </Note>
      )}
      {share?.path && (
        <Note label="Shared folder" title="Shared folder">
          <p>
            Folder: <code className="break-all">{share.path}</code>
          </p>
          {share.shareFolder?.backupPath && (
            <p>
              Backup on the VM: <code className="break-all">{share.shareFolder.backupPath}</code>
            </p>
          )}
          {share.shareFolder?.replaced && (
            <>
              <p>{share.shareFolder.replaced.count} files replaced or deleted on the VM.</p>
              <ul className="list-disc pl-5">
                {share.shareFolder.replaced.sample.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </>
          )}
        </Note>
      )}
      {(kind === 'attach' || kind === 'force_sync') &&
        (details.gitInit === 'created' || forceSync?.gitInit === 'created') && (
          <Note label="Git repository" title="Git repository">
            <p className="text-muted-foreground">Created a Git repository on this PC.</p>
          </Note>
        )}
      {kind === 'attach' && vmEdits.success && (
        <Note label="VM files" title={`Brought ${vmEdits.data.total} files from the VM`}>
          <p className="text-muted-foreground">{vmEdits.data.deleted} deletions.</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {vmEdits.data.sample.map((file) => (
              <li key={file.path}>
                {file.path}
                {file.deleted ? ' (deleted)' : ''}
              </li>
            ))}
          </ul>
        </Note>
      )}
      {kind === 'attach' && conflicts.success && (
        <Note
          label="File conflicts"
          title={`${conflicts.data.total} conflicts kept as .sync-conflict copies`}
        >
          <ul className="list-disc pl-5 text-muted-foreground">
            {conflicts.data.sample.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
          {conflicts.data.baselineOverCap && (
            <p className="text-muted-foreground">
              DevChain could not separate the new conflicts because the project had more than{' '}
              {CONFLICT_BASELINE_MAX.toLocaleString('en-US')} conflict copies before this Connect.
              This total includes all conflict copies.
            </p>
          )}
        </Note>
      )}
      {transcripts && transcriptStep && (
        <Note label="Transcript copy" title="Transcripts">
          <p className="text-muted-foreground">
            {transcripts.filesDone}/{transcripts.filesTotal} files,{' '}
            {formatBytes(transcripts.bytesDone)}/{formatBytes(transcripts.bytesTotal)};{' '}
            {transcripts.missing} recorded files missing{' '}
            {transcriptStep.id === 'transcripts_push' ? 'on this PC' : 'on the VM'}
            {transcripts.skipped > 0 &&
              `; ${transcripts.skipped} sessions have a transcript path that cannot be copied`}
            .
          </p>
        </Note>
      )}
      {trackWarnings.length > 0 && (
        <Note label="Track warnings" title="Check your tracks">
          {trackWarnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </Note>
      )}
      {laneWarnings.size > 0 && (
        <Note label="VM lanes" title="Forced handoff">
          {[...laneWarnings].map((warning) => (
            <p key={warning} className="text-muted-foreground">
              {warning}
            </p>
          ))}
        </Note>
      )}
      {typeof details.versionNote === 'string' && (
        <Note label="DevChain version" title="The VM runs another DevChain version">
          <p className="text-muted-foreground">{details.versionNote}</p>
        </Note>
      )}
      {dockerUserWarning && (
        <Note label="Docker user ids" title="The VM user has other ids than this PC">
          <p className="text-muted-foreground">{dockerUserWarning}</p>
        </Note>
      )}
      {kind === 'install_host' && checkWarnings.length > 0 && (
        <Note label="VM check warnings" title="The VM check passed with warnings">
          <ul className="list-disc pl-5 text-muted-foreground">
            {checkWarnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </Note>
      )}
      {kind === 'attach' && (
        <>
          <HomeFileCopyNote
            label="Git settings"
            title="This PC's git settings were not copied"
            outcome={details.gitConfig}
            error={details.gitConfigError}
            notOnPc="This PC has no readable global git config; the VM keeps its own git settings."
            kept="The VM keeps its own git settings."
          />
          <HomeFileCopyNote
            label="Claude instructions"
            title="This PC's Claude instructions were not copied"
            outcome={details.claudeInstructions}
            error={details.claudeInstructionsError}
            notOnPc="This PC has no ~/.claude/CLAUDE.md. The VM keeps any copy from an earlier Connect."
            kept="The VM keeps its own copy."
          />
        </>
      )}
      {(
        [
          ['guardWarning', 'Home git guard'],
          ['vmGuardWarning', 'VM git guard'],
          ['vmGuardSkipped', 'VM guard skipped'],
        ] as const
      ).map(([key, label]) =>
        typeof details[key] === 'string' && details[key] ? (
          <Note key={key} label={label} title={label}>
            <p className="text-muted-foreground">{details[key]}</p>
          </Note>
        ) : null,
      )}
      {verified.length > 0 && (
        <Note label="Login test results" title="Login tests">
          <ul className="space-y-1">
            {verified.map(([provider, result]) => (
              <li key={provider} data-testid={`verify-${provider}`}>
                <span className="font-medium">{providerName(provider)}</span> —{' '}
                {result.ok ? 'verified' : 'failed'}
                {!result.ok && result.hint ? `: ${result.hint}` : ''}
              </li>
            ))}
          </ul>
        </Note>
      )}
      {loss && (
        <Note label="Forced disconnect losses" title="Possible losses from the forced disconnect">
          <ul className="list-disc pl-5">
            {typeof loss.mirrorAgeMs === 'number' && (
              <li>Mirror was {Math.ceil(loss.mirrorAgeMs / 60_000)} minutes old.</li>
            )}
            {loss.fileSync !== undefined && (
              <FileSyncLossItems
                folders={lossFolders}
                generic="VM file changes were not synced back."
              />
            )}
            {loss.transcripts === 'remote-changes' && (
              <li>Claude and Codex transcripts changed on the VM.</li>
            )}
            <TrackLossItems loss={loss} />
            {loss.teamLanes === 'unfinalized' && <li>Agent time may include unfinalized work.</li>}
          </ul>
        </Note>
      )}
      {docker?.replaced && docker.replaced.length > 0 && state === 'running' && (
        <Note label="Docker replacement loss note" title="Docker replacement notice">
          <p>
            The VM copies being replaced ({docker.replaced.join(', ')}) are deleted first; Cancel
            will not bring them back.
          </p>
        </Note>
      )}
      {state === 'done' && dockerResult && (
        <Note label="Docker copy result" title="Docker copy result">
          <ul className="list-disc pl-5">
            {dockerResult.withoutData.map((name) => (
              <li key={name}>{name} was copied without its data.</li>
            ))}
            {dockerResult.dataOnly.map((name) => (
              <li key={name}>{name}: data only, no container was created.</li>
            ))}
          </ul>
          <AlreadyTargetOwners count={dockerResult.alreadyTargetEntries} />
        </Note>
      )}
      {copyBack && (
        <Note label="Docker copy home result" title="Docker data on this PC">
          <ul className="list-disc pl-5">
            {copyBack.copied?.map((label) => (
              <li key={`copied:${label}`}>{label}: VM data copied home.</li>
            ))}
            {copyBack.kept?.map((label) => (
              <li key={`kept:${label}`}>{label}: home data kept.</li>
            ))}
            {copyBack.skipped?.map((label) => (
              <li key={`skipped:${label}`}>{label}: not copied.</li>
            ))}
          </ul>
          <AlreadyTargetOwners count={copyBack.alreadyTargetEntries} />
          <p className="text-muted-foreground">
            The containers on this PC stay stopped; start them when you need them.
          </p>
        </Note>
      )}
      {copyBackPartial.length > 0 && (
        <Note label="Docker copy home incomplete" title="Docker data on this PC is incomplete">
          <p>
            The copy home of {copyBackPartial.join(', ')} did not finish. The VM still has the data:
            Disconnect again with Copy Docker data back to this PC.
          </p>
        </Note>
      )}
      {dockerStopSkipped && (
        <Note label="Docker stop skipped" title="Docker stop skipped">
          <p className="text-muted-foreground">{dockerStopSkipped}</p>
        </Note>
      )}
      {state === 'done' &&
        (kind === 'update_logins' || (isSharedVmGuardedKind(kind) && details.force !== true)) &&
        notSaved.length > 0 && (
          <Note label="Logins not saved" title="Logins not saved">
            {notSaved.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </Note>
        )}
      {savedLogins.length > 0 && (
        <Note label="Saved logins" title="Saved logins">
          {savedLogins.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </Note>
      )}
      {isSharedVmGuardedKind(kind) &&
        details.loginsNotReadAgain === true &&
        deletedVm(operation) && (
          <Note label="Logins not read again" title="Logins not read again">
            <p>
              The VM did not answer before it was deleted, so DevChain could not read its logins
              again. A login that was made there after the last read is lost.
            </p>
          </Note>
        )}
      {kind === 'reset_vm' && deletedVm(operation) && <PhonesNote details={details} />}
      {kind === 'reset_vm' && details.force === true && (
        <Note label="Forced reset loss note" title="Forced reset">
          <FamilyPullLines operation={operation} subject="the reset" />
          {resetLosses.length > 0 && (
            <ul className="list-disc pl-5">
              {resetLosses.map((item, index) => (
                <li key={`${item.projectId ?? 'project'}:${index}`}>
                  {item.projectId
                    ? `${names.projects.get(item.projectId) ?? item.projectId}: `
                    : ''}
                  Unsynced project changes or unfinalized agent time may have been lost.
                  {item.detach?.transcripts === 'remote-changes' &&
                    ' Claude and Codex transcripts changed on the VM may have been lost.'}
                  {item.detach?.trackWork?.length ? (
                    <ul className="list-disc pl-5">
                      <TrackLossItems loss={item.detach} />
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Note>
      )}
      {kind === 'destroy_vm' && details.force === true && (
        <Note label="Forced destruction loss note" title="Forced destruction">
          <FamilyPullLines operation={operation} subject="the destruction" />
        </Note>
      )}
    </div>
  );
}

const PROGRESS_FILL: Partial<Record<RemoteOperationDto['state'], string>> = {
  failed: 'bg-destructive',
  done: 'bg-status-ok',
};

interface ClaimProviderStateDto {
  generationId?: string;
  sessionId?: string;
}

export function OperationDetail({
  operation,
  names,
  pending,
  error,
  actions,
  ownedByParent = false,
}: {
  operation: RemoteOperationDto;
  names: ActivityNames;
  pending: boolean;
  /** The last Retry or Cancel refusal, shown as the server sent it. */
  error: string | null;
  actions: ActivityActions;
  ownedByParent?: boolean;
}) {
  const { state, details } = operation;
  const { current, total } = stepProgress(operation);
  const doneSteps = operation.steps.filter((step) => step.state === 'done').length;
  const failedStep = operation.steps.find((step) => step.state === 'failed');
  const cancelError = details.cancelError as { code?: string | null } | undefined;
  const failedInstall = operation.kind === 'install_host' && state === 'failed';
  // The last Cancel needs SSH access, so the form can also end the installation.
  const sshCancel = failedInstall && isHostInstallRetryFormCode(cancelError?.code);
  const sshRetry =
    sshCancel ||
    (failedInstall && operation.steps.some((step) => isHostInstallRetryFormCode(step.error?.code)));
  const recovery = projectRecovery(operation);
  const canRetry =
    !ownedByParent && state === 'failed' && !sshRetry && operation.kind !== 'git_owner';
  const canCancel = operation.cancellable === true;
  const formCancels = sshCancel && canCancel;
  const reauth =
    state === 'failed' && Array.isArray(details.reauth) ? (details.reauth as string[]) : [];
  const generations =
    state === 'running'
      ? Object.entries(
          (details.providerAuth ?? {}) as Record<string, ClaimProviderStateDto>,
        ).filter(([, provider]) => provider.generationId && provider.sessionId)
      : [];
  const vmName = names.remotes.get(operation.remoteId) ?? operation.remoteId;
  // The row shares one pending flag; only the pressed action spins. The disconnect
  // actions close Activity before anything runs, so they never spin here.
  const [pressed, setPressed] = useState<keyof ActivityActions | null>(null);
  const press = (key: keyof ActivityActions, run: () => void) => ({
    onClick: () => {
      setPressed(key);
      run();
    },
    disabled: pending,
    pending: pending && pressed === key,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <OperationStateChip state={state} />
        <span>Started {formatTime(operation.createdAt)}</span>
        {state !== 'running' && <span>Ended {formatTime(operation.updatedAt)}</span>}
      </div>

      {total > 0 && (
        <div className="space-y-1">
          <div
            role="progressbar"
            aria-label="Progress"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={doneSteps}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={cn('h-full rounded-full', PROGRESS_FILL[state] ?? 'bg-primary')}
              style={{ width: `${(doneSteps / total) * 100}%` }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Step {current} of {total}
          </p>
        </div>
      )}

      {failedStep && (
        <div
          role="alert"
          className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
        >
          <p className="font-medium">Stopped at “{stepLabel(operation, failedStep, names)}”</p>
          {failedStep.error && (
            <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words">
              {failedStep.error.message}
            </p>
          )}
          {failedStep.error?.code === 'INSTANCE_EXISTS' && <p>Already joined? Enter host:P.</p>}
        </div>
      )}

      <StepList operation={operation} names={names} />
      <OperationNotes operation={operation} names={names} />

      {generations.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {generations.map(([provider, login]) => (
            <Button
              key={provider}
              size="sm"
              variant="outline"
              onClick={() =>
                actions.openLogin({
                  id: login.generationId!,
                  provider,
                  sessionId: login.sessionId!,
                  state: 'waiting',
                  startedAt: operation.createdAt,
                  finishedAt: null,
                  entries: [],
                  error: null,
                })
              }
            >
              Open {providerName(provider)} sign-in
            </Button>
          ))}
        </div>
      )}

      {sshRetry && (
        <HostInstallRetryForm
          pending={pending}
          onRetry={(ssh) => actions.retry(operation, ssh)}
          onCancel={formCancels ? (ssh) => actions.cancel(operation, ssh) : undefined}
          initialKeyName={typeof details.sshKeyName === 'string' ? details.sshKeyName : undefined}
        />
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {state === 'running' && (
        <p className="text-sm text-muted-foreground">
          You can close this. The work goes on, and the row shows its progress.
        </p>
      )}

      {state === 'failed' &&
        operation.kind === 'force_sync' &&
        forceSyncCopyBlocksCancel(operation) && (
          <p className="text-sm">Retry, or force a disconnect from the project row.</p>
        )}
      {operation.kind === 'disconnect_all' &&
        failedStep?.error?.code === 'DOCKER_COPY_BACK_CHOICE_REQUIRED' && (
          <p className="text-sm">
            Cancel, then start Disconnect all again to choose from a fresh Docker check.
          </p>
        )}
      <div className="flex flex-wrap gap-2">
        {canRetry && (
          <Button size="sm" {...press('retry', () => actions.retry(operation))}>
            Retry
          </Button>
        )}
        {reauth.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            {...press('reauth', () => actions.reauth(operation, reauth))}
            data-testid="reauth-button"
          >
            Re-authenticate {reauth.join(', ')}
          </Button>
        )}
        {recovery?.includes('disconnect-instead') && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => actions.disconnectInstead(operation)}
            disabled={pending}
          >
            Disconnect instead
          </Button>
        )}
        {!ownedByParent && recovery?.includes('force-disconnect') && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => actions.forceDisconnect(operation)}
            disabled={pending}
          >
            Force disconnect
          </Button>
        )}
        {canCancel && !formCancels && (
          <Button size="sm" variant="outline" {...press('cancel', () => actions.cancel(operation))}>
            Cancel
          </Button>
        )}
        {state === 'done' &&
          operation.kind === 'attach' &&
          operation.projectId &&
          actions.openChat && (
            <Button size="sm" onClick={() => actions.openChat!(operation.projectId!)}>
              Open Chat
            </Button>
          )}
        {state === 'done' &&
          ['create_vm', 'claim', 'install_host'].includes(operation.kind) &&
          actions.connectProject && (
            <Button size="sm" onClick={() => actions.connectProject!(operation.remoteId)}>
              Connect a project to {vmName}
            </Button>
          )}
      </div>
    </div>
  );
}

/** One line under an operation in the Activity list. */
export function operationSummary(operation: RemoteOperationDto): string {
  if (operation.state === 'failed') {
    const error = errorFirstLine(operation);
    return error ?? 'Stopped';
  }
  if (operation.state === 'running') {
    const { current, total } = stepProgress(operation);
    const step = operation.steps.find((candidate) => candidate.state === 'running');
    return total > 0 ? `Step ${current} of ${total}${step ? `: ${step.label}` : ''}` : 'Running';
  }
  return `${STATE_CHIPS[operation.state].label} ${formatTime(operation.updatedAt)}`;
}
