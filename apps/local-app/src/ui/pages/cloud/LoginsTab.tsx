import { useId, useState, type FormEvent } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { PROVIDER_AUTH_LABEL_MAX_LENGTH } from '@/modules/provider-auth/provider-auth.dto';
import type { RemoteListItemDto } from '@/modules/remotes/dtos/remote.dto';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Badge } from '@/ui/components/ui/badge';
import { Button } from '@/ui/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/ui/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/components/ui/dropdown-menu';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { BusyStatus } from '@/ui/components/ui/spinner';
import { useProviderAuth } from '@/ui/hooks/useProviderAuth';
import type { ProviderAuthEntryItem } from './lib/remote-vm-contracts';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { AddLoginDialog, type AddLoginProvider } from './AddLoginDialog';
import {
  LOGIN_PROVIDERS,
  LOGIN_SECTION_ORDER,
  PROVIDER_NAMES,
  savedFromText,
} from './login-choices';

const SECTION_ORDER = LOGIN_SECTION_ORDER;
type SectionProvider = (typeof SECTION_ORDER)[number];

function usesEntry(remote: RemoteListItemDto, entryId: string): boolean {
  return Object.values(remote.logins ?? {}).some((recorded) => recorded.entryIds.includes(entryId));
}

/**
 * The VMs a login can be assigned to: a free login goes to any of them, a
 * token to those that do not use it yet. Change logins has no row for other keys.
 */
function assignableTo(
  entry: ProviderAuthEntryItem,
  targets: readonly RemoteListItemDto[],
): readonly RemoteListItemDto[] {
  if (!(LOGIN_PROVIDERS as readonly string[]).includes(entry.provider)) return [];
  if (entry.kind === 'family') return entry.checkedOutRemoteId ? [] : targets;
  return targets.filter((remote) => !usesEntry(remote, entry.id));
}

/**
 * How Release goes. `change` and `activity` remove the login from the VM first. A missing fact
 * means `plain`, which never removes anything from a VM.
 */
type ReleasePath = { kind: 'plain' } | { kind: 'change' | 'activity'; remote: RemoteListItemDto };

function releasePathOf(
  entry: ProviderAuthEntryItem,
  entries: readonly ProviderAuthEntryItem[],
  changeable: readonly RemoteListItemDto[],
  stoppedLoginChanges: ReadonlySet<string>,
): ReleasePath {
  const remote = changeable.find((candidate) => candidate.id === entry.checkedOutRemoteId);
  if (!remote || remote.homePathMatches === false) return { kind: 'plain' };
  // None in Change logins is for a whole provider, so this login must be its only one there.
  const recorded = remote.logins?.[entry.provider]?.entryIds;
  const held = entries.filter(
    (other) =>
      other.kind === 'family' &&
      other.provider === entry.provider &&
      other.checkedOutRemoteId === remote.id,
  );
  if (recorded?.length !== 1 || recorded[0] !== entry.id || held.length !== 1) {
    return { kind: 'plain' };
  }
  return { kind: stoppedLoginChanges.has(remote.id) ? 'activity' : 'change', remote };
}

function ReleaseText({ entry, path }: { entry: ProviderAuthEntryItem; path: ReleasePath }) {
  if (path.kind === 'plain') {
    return (
      <>
        The VM&apos;s copy will stop being written back to this login. If the VM is online, DevChain
        pulls its newest login before releasing it. If the VM has a copy, it can still use this
        login. Do not assign the login to another VM while this VM uses it.
      </>
    );
  }
  const provider = (PROVIDER_NAMES as Record<string, string>)[entry.provider] ?? entry.provider;
  return (
    <>
      <span className="block">
        {path.kind === 'change'
          ? `DevChain put this login on ${path.remote.name}, and the VM can still use it. Change logins with None for ${provider} removes it from the VM and frees it here.`
          : 'A login change of this VM stopped. Finish it there with Retry.'}
      </span>
      <span className="mt-2 block">
        Release here only: This frees the login here and removes nothing from the VM. If the VM
        still has it, do not assign it to another VM: two VMs with one login sign each other out.
      </span>
    </>
  );
}

const RELEASE_BUTTONS = {
  plain: 'Release',
  change: 'Open Change logins',
  activity: 'Open Activity',
} as const;

function formatTime(value: string | null): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toLocaleString();
}

function EntryRow({
  entry,
  remotes,
  assignTo,
  releasing,
  deleting,
  onRename,
  onAssign,
  onRelease,
  onDelete,
}: {
  entry: ProviderAuthEntryItem;
  remotes: readonly RemoteListItemDto[];
  /** The VMs this entry can be assigned to now; Assign hides when there are none. */
  assignTo: readonly RemoteListItemDto[];
  releasing: boolean;
  deleting: boolean;
  /** Resolves when the server accepted the label; a refusal rejects with the server's error. */
  onRename: (label: string) => Promise<void>;
  onAssign: (remote: RemoteListItemDto) => void;
  onRelease: () => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();

  const nameOf = (remoteId: string | null) =>
    (remoteId && remotes.find((remote) => remote.id === remoteId)?.name) || 'a VM';
  const login = entry.kind === 'family';
  const holder = login ? entry.checkedOutRemoteId : null;
  const usedBy = login
    ? []
    : remotes.filter((remote) => usesEntry(remote, entry.id)).map((remote) => remote.name);
  let place: string;
  if (login) place = holder ? `On ${nameOf(holder)}` : 'Free';
  else place = usedBy.length > 0 ? `Used by ${usedBy.join(', ')}` : 'Not used';
  const source = savedFromText(entry);
  const checked = formatTime(entry.lastVerifiedAt);
  const saved = login ? formatTime(entry.lastWritebackAt) : null;

  const trimmed = (draft ?? '').trim();
  const canSave = !saving && trimmed.length > 0 && trimmed !== entry.label;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onRename(trimmed);
      setDraft(null);
    } catch (cause) {
      setError(getErrorMessage(cause, 'Could not rename the login.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li
      aria-label={entry.label}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          {draft === null ? (
            <span className="break-all font-medium">{entry.label}</span>
          ) : (
            <form
              onSubmit={(event) => void save(event)}
              className="flex flex-wrap items-center gap-2"
            >
              <Label htmlFor={fieldId} className="sr-only">
                Name
              </Label>
              <Input
                id={fieldId}
                value={draft}
                maxLength={PROVIDER_AUTH_LABEL_MAX_LENGTH}
                autoFocus
                disabled={saving}
                aria-invalid={error ? true : undefined}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    setDraft(null);
                  }
                }}
                className="h-7 w-56 max-w-full"
              />
              <Button type="submit" size="sm" disabled={!canSave} pending={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => setDraft(null)}
              >
                Cancel
              </Button>
              {error && (
                <p role="alert" className="w-full text-sm text-destructive">
                  {error}
                </p>
              )}
            </form>
          )}
          <Badge variant="secondary">{login ? 'Login' : 'Token'}</Badge>
          <span className="text-muted-foreground">
            {place}
            {source && ` · ${source}`}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          {checked ? `Checked ${checked}` : 'Not checked yet'}
          {saved && ` · Saved from ${nameOf(holder)} ${saved}`}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {draft === null && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Rename ${entry.label}`}
            onClick={() => {
              setError(null);
              setDraft(entry.label);
            }}
          >
            <Pencil aria-hidden="true" className="h-4 w-4" />
          </Button>
        )}
        {assignTo.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" aria-label={`Assign ${entry.label}`}>
                Assign
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {assignTo.map((remote) => (
                <DropdownMenuItem key={remote.id} onSelect={() => onAssign(remote)}>
                  {remote.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {holder && (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Release ${entry.label}`}
            onClick={onRelease}
            disabled={releasing}
          >
            Release
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Delete ${entry.label}`}
          onClick={onDelete}
          disabled={deleting}
        >
          <Trash2 aria-hidden="true" className="h-4 w-4" />
        </Button>
      </div>
    </li>
  );
}

/**
 * The vault by provider: each login with its type, where it is used and when
 * it was last checked, plus one Add login dialog for every provider.
 */
export function LoginsTab({
  remotes,
  assignTargets = [],
  onAssign,
  stoppedLoginChanges = new Set(),
  onRemoveFromVm,
}: {
  remotes: readonly RemoteListItemDto[];
  /** The VMs that accept a login change now; Assign offers only these. */
  assignTargets?: readonly RemoteListItemDto[];
  /** Opens Change logins for the VM with this entry chosen in its provider's row. */
  onAssign?: (remote: RemoteListItemDto, entry: ProviderAuthEntryItem) => void;
  /** VMs with a stopped login change that only Retry can finish. */
  stoppedLoginChanges?: ReadonlySet<string>;
  /** Opens where the VM's copy of this login is removed: Change logins, or the stopped change. */
  onRemoveFromVm?: (remote: RemoteListItemDto, entry: ProviderAuthEntryItem) => void;
}) {
  const { entries, entriesLoading, remove, rename, release } = useProviderAuth();
  const [adding, setAdding] = useState<{ provider?: AddLoginProvider } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProviderAuthEntryItem | null>(null);
  // The path is fixed when the dialog opens, so a button cannot change under a click.
  const [releaseTarget, setReleaseTarget] = useState<{
    entry: ProviderAuthEntryItem;
    path: ReleasePath;
  } | null>(null);

  const known = new Set<string>(SECTION_ORDER);
  const sections: Array<{
    key: string;
    title: string;
    provider: AddLoginProvider;
    items: ProviderAuthEntryItem[];
  }> = [
    ...SECTION_ORDER.map((provider: SectionProvider) => ({
      key: provider,
      title: PROVIDER_NAMES[provider],
      provider: provider as AddLoginProvider,
      items: entries.filter((entry) => entry.provider === provider),
    })),
    {
      key: 'other',
      title: 'Other keys',
      provider: 'other',
      items: entries.filter((entry) => !known.has(entry.provider)),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">
          Logins for your VMs, stored encrypted on this PC. A token can serve every VM; a login
          belongs to one VM at a time.
        </p>
        <Button size="sm" onClick={() => setAdding({})}>
          <Plus aria-hidden="true" className="mr-1 h-4 w-4" />
          Add login
        </Button>
      </div>
      {entriesLoading ? (
        <BusyStatus className="text-sm text-muted-foreground">Loading logins…</BusyStatus>
      ) : (
        sections.map((section) => (
          <Card key={section.key}>
            <CardHeader className="pb-2">
              <CardTitle id={`logins-${section.key}`} className="text-base">
                {section.title}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {section.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No login yet.{' '}
                  <Button
                    variant="link"
                    className="h-auto p-0"
                    onClick={() => setAdding({ provider: section.provider })}
                  >
                    {section.provider === 'other' ? 'Add a key' : `Add a ${section.title} login`}
                  </Button>
                </p>
              ) : (
                <ul aria-labelledby={`logins-${section.key}`} className="divide-y">
                  {section.items.map((entry) => (
                    <EntryRow
                      key={entry.id}
                      entry={entry}
                      remotes={remotes}
                      assignTo={onAssign ? assignableTo(entry, assignTargets) : []}
                      releasing={release.isPending && release.variables === entry.id}
                      deleting={remove.isPending && remove.variables === entry.id}
                      onRename={async (label) => {
                        await rename.mutateAsync({ id: entry.id, label });
                      }}
                      onAssign={(remote) => onAssign?.(remote, entry)}
                      onRelease={() =>
                        setReleaseTarget({
                          entry,
                          path: onRemoveFromVm
                            ? releasePathOf(entry, entries, assignTargets, stoppedLoginChanges)
                            : { kind: 'plain' },
                        })
                      }
                      onDelete={() => setDeleteTarget(entry)}
                    />
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        ))
      )}
      {adding && (
        <AddLoginDialog initialProvider={adding.provider} onClose={() => setAdding(null)} />
      )}
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={() => {
          if (deleteTarget) remove.mutate(deleteTarget.id);
        }}
        title={`Delete ${deleteTarget?.label ?? 'this login'}?`}
        description="The stored login is removed. A login on a VM is released for reuse."
        confirmText="Delete"
        cancelText="Cancel"
        variant="destructive"
      />
      <ConfirmDialog
        open={releaseTarget !== null}
        onOpenChange={(open) => {
          if (!open) setReleaseTarget(null);
        }}
        onConfirm={() => {
          if (!releaseTarget) return;
          const { entry, path } = releaseTarget;
          if (path.kind === 'plain') release.mutate(entry.id);
          else onRemoveFromVm?.(path.remote, entry);
        }}
        title={`Release ${releaseTarget?.entry.label ?? 'this login'}?`}
        description={
          releaseTarget && <ReleaseText entry={releaseTarget.entry} path={releaseTarget.path} />
        }
        confirmText={RELEASE_BUTTONS[releaseTarget?.path.kind ?? 'plain']}
        secondaryAction={
          releaseTarget && releaseTarget.path.kind !== 'plain'
            ? {
                text: 'Release here only',
                onClick: () => {
                  release.mutate(releaseTarget.entry.id);
                  setReleaseTarget(null);
                },
              }
            : undefined
        }
        cancelText="Cancel"
        loading={release.isPending}
        confirmDisabled={releaseTarget === null}
      />
    </div>
  );
}
