import { useQueries, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { ChevronDown } from 'lucide-react';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { fetchActiveSessions, fetchAgentSummary, type ActiveSession } from '@/ui/lib/sessions';
import { trackQueries } from '@/ui/lib/tracks';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';
import {
  isTerminalControl,
  terminalBlockedByDialog,
  sessionDiscriminator,
} from '@/ui/components/terminal/terminal-controls';
import type { TerminalWindowState } from './TerminalWindowsContext';
import {
  selectSessionQuestions,
  useTerminalQuestions,
} from '@/ui/components/terminal/questions/context';

export interface SessionSwitcherProps {
  current: TerminalWindowState;
  isFocused: boolean;
  /** `projectId` is the project whose list has the session. */
  onSessionSwitch: (session: ActiveSession, projectId: string | null) => void;
}

export function SessionSwitcher({ current, isFocused, onSessionSwitch }: SessionSwitcherProps) {
  const { selectedProjectId } = useSelectedProject();
  const apiFetch = useFetchFactory();
  const [open, setOpen] = useState(false);
  const attention = useTerminalQuestions();
  const { data: sessions = [] } = useQuery({
    queryKey: ['active-sessions', selectedProjectId],
    queryFn: () => fetchActiveSessions(selectedProjectId!, apiFetch),
    enabled: Boolean(selectedProjectId && (isFocused || open)),
    refetchInterval: isFocused ? 10000 : false,
  });
  const agentIds = [...new Set(sessions.flatMap((s) => (s.agentId ? [s.agentId] : [])))];
  const agents = useQueries({
    queries: agentIds.map((id) => ({
      queryKey: ['terminal-window', 'agent', id],
      queryFn: () => fetchAgentSummary(id, apiFetch),
      enabled: open,
      staleTime: 300000,
    })),
  });
  const { data: tracks } = useQuery(
    trackQueries.list(apiFetch, open ? (selectedProjectId ?? null) : null),
  );
  const sessionIds = sessions.map((session) => session.id);
  const agentsById = new Map(agentIds.map((id, index) => [id, agents[index]?.data]));
  const trackNames = new Map(tracks?.map(({ id, name }) => [id, name]));

  useEffect(() => {
    if (!isFocused) return;
    const switchByNumber = (event: KeyboardEvent) => {
      if (
        !event.ctrlKey ||
        !event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.defaultPrevented ||
        event.repeat ||
        isTerminalControl(event.target) ||
        terminalBlockedByDialog()
      )
        return;
      if (
        event.target instanceof Element &&
        event.target !== document.body &&
        event.target.closest<HTMLElement>('[data-terminal-session]')?.dataset.terminalSession !==
          current.sessionId
      )
        return;
      const index = /^Digit[1-9]$/.test(event.code)
        ? Number(event.code.slice(-1)) - 1
        : '!@#$%^&*('.indexOf(event.key);
      const target = sessions[index];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      if (target.id !== current.sessionId) onSessionSwitch(target, selectedProjectId ?? null);
    };
    document.addEventListener('keydown', switchByNumber, true);
    return () => document.removeEventListener('keydown', switchByNumber, true);
  }, [isFocused, sessions, current.sessionId, onSessionSwitch, selectedProjectId]);

  const detail = (name: string) => current.details?.find((d) => d.label === name)?.value;
  const { active: question } = selectSessionQuestions(attention, current.sessionId ?? '');
  const agent = question?.agentName ?? detail('Agent') ?? current.title;
  const track = question?.trackName ?? detail('Track') ?? 'Main';
  const icon = detail('providerIcon');
  const label = `${agent} • ${track} • ${current.sessionId?.slice(0, 8)}`;
  return (
    <Menu.Root open={open} onOpenChange={setOpen} modal={false}>
      <Menu.Trigger asChild>
        <button
          type="button"
          aria-label={`Switch session, ${label}`}
          title={label}
          className="flex min-w-0 max-w-[65%] items-center gap-2 rounded px-1 py-1 text-xs hover:bg-accent"
        >
          {icon && <img src={icon} alt="" className="h-4 w-4 shrink-0" />}
          <span className="truncate font-semibold">{agent}</span>
          <span className="truncate border-l border-border pl-2 text-muted-foreground">
            {track}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0" />
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onCloseAutoFocus={(event) => event.preventDefault()}
          className="z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[95vw] overflow-y-auto rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
        >
          {sessions.map((session, index) => {
            const summary = session.agentId ? agentsById.get(session.agentId) : null;
            const name = summary?.name ?? session.name ?? 'Session';
            const scope = summary?.trackId
              ? (trackNames.get(summary.trackId) ?? summary.trackId.slice(0, 8))
              : 'Main';
            return (
              <Menu.Item
                key={session.id}
                disabled={current.sessionId === session.id}
                onSelect={() => onSessionSwitch(session, selectedProjectId ?? null)}
                className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 outline-none focus:bg-accent data-[disabled]:opacity-60"
              >
                <span className="truncate">{name}</span>
                <span className="truncate text-muted-foreground">{scope}</span>
                <span className="ml-auto font-mono text-xs">
                  {sessionDiscriminator(session.id, sessionIds)}
                </span>
                {index < 9 && (
                  <kbd className="text-xs text-muted-foreground">Ctrl+Shift+{index + 1}</kbd>
                )}
              </Menu.Item>
            );
          })}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
