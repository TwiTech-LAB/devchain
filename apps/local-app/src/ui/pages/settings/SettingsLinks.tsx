import { useState, type MouseEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Cpu,
  KeyRound,
  Link2,
  MessageSquare,
  Plug,
  SlidersHorizontal,
  Sparkles,
  Terminal,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/ui/components/ui/dropdown-menu';
import { settingsGroups, settingsHref, type SettingsItem } from './settingsNavigation';

const icons = {
  'operator-mcp': Plug,
  checks: CircleCheck,
  memory: Cpu,
  general: SlidersHorizontal,
  terminal: Terminal,
  skills: Sparkles,
  messaging: MessageSquare,
  events: Bell,
  integrations: Link2,
  vault: KeyRound,
};

export function SettingsIndex() {
  const location = useLocation();
  return (
    <nav aria-label="Settings navigation" className="[container-type:inline-size]">
      <div className="grid gap-x-8 gap-y-7 pt-2 [@container(min-width:640px)]:grid-cols-2 [@container(min-width:640px)]:gap-y-12">
        {settingsGroups.map(({ label, items }) => (
          <section key={label} aria-label={label}>
            <h2 className="pb-2 font-semibold">{label}</h2>
            <ul className="divide-y border-y">
              {items.map(({ key, label, description }) => {
                const Icon = icons[key];
                return (
                  <li key={key}>
                    <Link
                      to={settingsHref(location, key)}
                      aria-label={label}
                      aria-describedby={`settings-${key}`}
                      className="flex min-h-[4.5rem] items-center gap-4 rounded-md px-2 py-3 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Icon aria-hidden className="h-5 w-5 shrink-0 text-muted-foreground" />
                      <span className="flex-1 space-y-0.5">
                        <span className="block font-semibold">{label}</span>
                        <span id={`settings-${key}`} className="block text-muted-foreground">
                          {description}
                        </span>
                      </span>
                      <ChevronRight
                        aria-hidden
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                      />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </nav>
  );
}

export function SettingsSwitcher({ current }: { current: SettingsItem }) {
  const location = useLocation();
  const [open, setOpen] = useState(false);

  function reselect(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setOpen(false);
  }

  return (
    // Let focus move into an arriving token dialog and dismiss the menu.
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        data-settings-switcher
        className="flex min-h-9 items-center gap-2 rounded-md px-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {current.label}
        <ChevronDown aria-hidden className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        collisionPadding={8}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 max-w-[calc(100vw-1rem)] divide-y overflow-y-auto overscroll-contain"
        onKeyDown={(event) => event.stopPropagation()}
      >
        {settingsGroups.map(({ label, items }) => (
          <DropdownMenuGroup key={label} aria-label={label} className="py-1">
            <DropdownMenuLabel className="text-xs text-muted-foreground">{label}</DropdownMenuLabel>
            {items.map(({ key, label }) => {
              const Icon = icons[key];
              const active = key === current.key;
              return (
                <DropdownMenuItem
                  key={key}
                  asChild
                  className="min-h-9 cursor-pointer gap-3 aria-[current=page]:bg-selected aria-[current=page]:text-selected-foreground"
                >
                  <Link
                    to={active ? location : settingsHref(location, key)}
                    onClick={active ? reselect : undefined}
                    aria-current={active ? 'page' : undefined}
                  >
                    <Icon aria-hidden className="h-4 w-4 text-muted-foreground" />
                    {label}
                    {active && <Check aria-hidden className="ml-auto h-4 w-4 text-primary" />}
                  </Link>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
