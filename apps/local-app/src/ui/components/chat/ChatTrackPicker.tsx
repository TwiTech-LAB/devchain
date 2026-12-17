import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
  type Ref,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ellipsis, GitBranch, HelpCircle, Layers, Plus, Square } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/components/ui/dropdown-menu';
import { DocsViewer } from '@/ui/components/shared/DocsViewer';
import { useFeatureHelp } from '@/ui/components/shared/HelpButton';
import { PresetDialog, type PresetChoices } from './PresetDialog';
import { HeaderTrackSwitcher } from '@/ui/components/shared/HeaderTrackSwitcher';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { useCrudMutation } from '@/ui/hooks/useCrudMutations';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import { useFormDialog } from '@/ui/hooks/useFormDialog';
import {
  cacheCreatedTrack,
  trackQueries,
  tracksQueryKeys,
  createTrack,
  type TrackDetails,
} from '@/ui/lib/tracks';
import { getErrorMessage } from '@/ui/lib/toast-helpers';
import { ChatTrackStrip, TrackCounts } from './ChatTrackStrip';
import { dismissOnEscape, TrackAction, useTrackOverlay } from './TrackOverlays';

export interface ChatTrackPickerProps {
  onCreate: () => void;
  moreActionsRef?: Ref<HTMLButtonElement>;
  returnToActions?: (event: Event) => void;
  mainProjectId?: string | null;
  tracks?: TrackDetails[];
  tracksError: boolean;
  trackId: string;
  onSelect: (trackId: string) => void;
}

const selectClassName =
  'w-full min-w-0 rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground';

const createValues = () => ({ name: '', baseBranch: '' });

function ChatTrackSelect({
  tracks,
  trackId,
  onSelect,
  triggerRef,
}: Pick<ChatTrackPickerProps, 'trackId' | 'onSelect'> & {
  tracks: TrackDetails[];
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  useTrackOverlay(open);
  return (
    <HeaderTrackSwitcher
      value={trackId}
      onValueChange={onSelect}
      onOpenChange={setOpen}
      triggerRef={triggerRef}
      options={[
        { value: 'main', label: 'Main' },
        ...tracks.map(({ id, name, branch }) => ({ value: id, label: name, detail: branch })),
      ]}
    />
  );
}

function MainTrackCounts({ projectId }: { projectId: string }) {
  const fetchFn = useFetchFactory();
  const { data: status, isError } = useQuery(trackQueries.mainStatus(fetchFn, projectId));
  return isError || !status ? null : <TrackCounts track={status} />;
}

function stopSessionsLabel(count: number) {
  if (count === 0) return 'Stop all sessions…';
  if (count === 1) return 'Stop 1 session…';
  return `Stop all ${count} sessions…`;
}

interface ChatTrackActions extends PresetChoices {
  onlineCount: number;
  terminatingAll: boolean;
  onStop: () => void;
}

export const ChatTrackPicker = memo(function ChatTrackPicker({
  onCreate,
  mainProjectId,
  tracks,
  tracksError,
  trackId,
  onSelect,
  triggerRef,
  moreActionsRef,
  returnToActions,
  onlineCount,
  terminatingAll,
  onStop,
  ...choices
}: ChatTrackPickerProps & ChatTrackActions & { triggerRef?: Ref<HTMLButtonElement> }) {
  const selected = tracks?.find((track) => track.id === trackId);
  const name = selected?.name ?? 'Main';
  const row = useRef<HTMLDivElement>(null);
  const [menuOffset, setMenuOffset] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const help = useFeatureHelp('chat');
  const presetsDisabled = !mainProjectId || !choices.presets.length || choices.applying;
  const showPresets = presetsOpen && !presetsDisabled;
  useTrackOverlay(menuOpen || showPresets || help.open);

  useEffect(() => {
    setMenuOpen(false);
    setPresetsOpen(false);
  }, [trackId, mainProjectId]);

  useEffect(() => {
    if (presetsDisabled) setPresetsOpen(false);
  }, [presetsDisabled]);

  function toggleMenu(open: boolean) {
    const header = row.current;
    if (open && header?.parentElement) {
      const below =
        header.parentElement.getBoundingClientRect().bottom - header.getBoundingClientRect().bottom;
      setMenuOffset(Math.min(36, below));
    }
    setMenuOpen(open);
  }

  function renderMenu(items: ReactNode) {
    return (
      <DropdownMenuContent
        align="end"
        sideOffset={10 + menuOffset}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-56 max-w-[calc(100vw-1rem)] overflow-y-auto"
        onCloseAutoFocus={returnToActions}
      >
        {items}
        <DropdownMenuItem
          disabled={!onlineCount || terminatingAll}
          onSelect={onStop}
          className="text-destructive focus:text-destructive"
        >
          <Square className="mr-2 h-4 w-4" aria-hidden />
          {stopSessionsLabel(onlineCount)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => help.handleOpenChange(true)}>
          <HelpCircle className="mr-2 h-4 w-4" aria-hidden />
          Chat help
        </DropdownMenuItem>
      </DropdownMenuContent>
    );
  }

  return (
    <section aria-label="Track controls" className="space-y-0.5">
      {tracks && tracks.length > 0 && (
        <ChatTrackSelect
          tracks={tracks}
          trackId={trackId}
          onSelect={onSelect}
          triggerRef={triggerRef}
        />
      )}
      <DropdownMenu open={menuOpen} onOpenChange={toggleMenu}>
        <div ref={row} className="flex items-center gap-1">
          <GitBranch aria-hidden className="mr-1 h-4 w-4 shrink-0 text-muted-foreground" />
          <span
            className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight"
            title={name}
          >
            {name}
          </span>
          {onlineCount > 0 && (
            <span className="mr-1.5 inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span className="h-[7px] w-[7px] rounded-full bg-status-ok" aria-hidden />
              {onlineCount} online
            </span>
          )}
          <TrackAction label="Create track" className="h-[30px] w-[30px]" onClick={onCreate}>
            <Plus className="h-4 w-4" aria-hidden />
          </TrackAction>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              ref={moreActionsRef}
              variant="ghost"
              size="icon"
              className="h-[30px] w-[30px] shrink-0 text-muted-foreground data-[state=open]:bg-accent"
              aria-label="More actions"
              title="More actions"
            >
              <Ellipsis className="h-4 w-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </div>
        {selected ? (
          <ChatTrackStrip
            key={selected.id}
            track={selected}
            renderMenu={renderMenu}
            returnToActions={returnToActions}
          />
        ) : (
          renderMenu(
            <DropdownMenuItem disabled={presetsDisabled} onSelect={() => setPresetsOpen(true)}>
              <Layers className="mr-2 h-4 w-4" aria-hidden />
              Agent presets
            </DropdownMenuItem>,
          )
        )}
      </DropdownMenu>
      {mainProjectId && <MainTrackCounts key={mainProjectId} projectId={mainProjectId} />}
      {tracksError && (
        <p role="alert" className="w-full text-xs text-destructive">
          Unable to load tracks.
        </p>
      )}
      <PresetDialog
        {...choices}
        open={showPresets}
        onOpenChange={setPresetsOpen}
        onCloseAutoFocus={returnToActions}
      />
      <DocsViewer
        onKeyDown={dismissOnEscape(help.handleOpenChange)}
        open={help.open}
        onOpenChange={help.handleOpenChange}
        slug={help.docSlug}
        onCloseAutoFocus={returnToActions}
      />
    </section>
  );
});

export function useCreateTrackDialog(projectId: string | null) {
  const dialog = useFormDialog({ createValues });
  const { close } = dialog;
  useEffect(() => close(), [projectId, close]);
  return dialog;
}

export function CreateTrackDialog({
  projectId,
  trackId,
  onSelect,
  dialog,
}: {
  projectId: string;
  trackId?: string;
  onSelect: ChatTrackPickerProps['onSelect'];
  dialog: ReturnType<typeof useCreateTrackDialog>;
}) {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();

  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(
    () => () => {
      trigger.current = null;
    },
    [projectId, trackId],
  );
  const { values } = dialog;
  const listKey = tracksQueryKeys.list(projectId);
  const create = useCrudMutation({
    mutationFn: (input: typeof values) =>
      createTrack(fetchFn, projectId, { ...input, baseBranch: input.baseBranch || undefined }),
    toast: {
      success: (track) => ({ title: `Created track ${track.name}`, description: track.branch }),
      error: (error) => ({
        title: 'Unable to create track',
        description: getErrorMessage(error, 'Failed to create track'),
      }),
    },
    onSuccessSideEffects: async (track) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      cacheCreatedTrack(queryClient, projectId, track);
      trigger.current = null;
      onSelect(track.id);
      dialog.close();
      void queryClient.invalidateQueries({ queryKey: listKey });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (values.name.trim() && !create.isPending) create.mutate(values);
  }

  return (
    <Dialog open={dialog.isOpen} onOpenChange={create.isPending ? undefined : dialog.onOpenChange}>
      <DialogContent
        onOpenAutoFocus={() => {
          const active = document.activeElement;
          trigger.current = active instanceof HTMLButtonElement ? active : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (trigger.current?.isConnected) trigger.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Create track</DialogTitle>
          <DialogDescription>
            Copy all agents and teams from Main into a new worktree.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <TrackFields projectId={projectId} dialog={dialog} />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={create.isPending}
              onClick={dialog.close}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!values.name.trim() || create.isPending}>
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TrackFields({
  projectId,
  dialog,
  disabled,
}: {
  projectId: string;
  dialog: ReturnType<typeof useCreateTrackDialog>;
  disabled?: boolean;
}) {
  const id = useId();
  const fetchFn = useFetchFactory();
  const branches = useQuery({
    ...trackQueries.baseBranches(fetchFn, projectId),
    enabled: dialog.isOpen,
  });
  const currentBranch = branches.data?.find((branch) => branch.isCurrent)?.name;
  const { values } = dialog;
  return (
    <>
      <div className="space-y-1">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          disabled={disabled}
          id={`${id}-name`}
          required
          value={values.name}
          onChange={(event) => dialog.patchValues({ name: event.target.value })}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-base`}>Base branch</Label>
        <select
          disabled={disabled}
          id={`${id}-base`}
          className={selectClassName}
          value={values.baseBranch}
          onChange={(event) => dialog.patchValues({ baseBranch: event.target.value })}
        >
          <option value="">
            {currentBranch ? `Current branch (${currentBranch})` : 'Current branch'}
          </option>
          {branches.data?.map((branch) => (
            <option key={branch.name} value={branch.name}>
              {branch.name}
            </option>
          ))}
        </select>
        {branches.isError && <p className="text-sm text-destructive">Unable to load branches.</p>}
      </div>
    </>
  );
}
