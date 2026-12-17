import { createContext, useContext, useState, type KeyboardEvent, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { GitBranch } from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import { useLowerTerminalWindows } from '@/ui/terminal-windows';

// Standalone pages render inline. Inside Layout, null means the header is not ready.
export const HeaderTrackTarget = createContext<HTMLElement | null | undefined>(undefined);

export interface HeaderTrackSwitcherProps {
  options: readonly { value: string; label: string; detail?: string }[];
  value: string;
  placeholder?: string;
  onValueChange: (value: string) => void;
  triggerRef?: Ref<HTMLButtonElement>;
  onOpenChange?: (open: boolean) => void;
}

function keepPickerKeysLocal(event: KeyboardEvent) {
  // Radix selects on Enter without preventing the shell's terminal shortcut.
  if (event.key.length === 1 || event.key === 'Enter') event.stopPropagation();
}

function PortalTrackSelect(props: HeaderTrackSwitcherProps) {
  const [open, setOpen] = useState(false);
  useLowerTerminalWindows(open);
  function changeOpen(next: boolean) {
    setOpen(next);
    props.onOpenChange?.(next);
  }
  return <TrackSelect {...props} onOpenChange={changeOpen} />;
}

function TrackSelect({
  options,
  value,
  placeholder,
  onValueChange,
  triggerRef,
  onOpenChange,
}: HeaderTrackSwitcherProps) {
  const label = options.find((option) => option.value === value)?.label;
  return (
    <Select value={value} onValueChange={onValueChange} onOpenChange={onOpenChange}>
      <SelectTrigger
        ref={triggerRef}
        aria-label="Track"
        title={label ?? placeholder}
        onKeyDown={keepPickerKeysLocal}
        className="w-40 min-w-0 max-w-48 gap-2 text-left [&>span]:min-w-0 [&>span]:flex-1 [&>svg]:shrink-0"
      >
        <GitBranch aria-hidden className="h-4 w-4 text-muted-foreground" />
        <SelectValue placeholder={placeholder}>
          <span className="block truncate">{label}</span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent
        align="start"
        collisionPadding={8}
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onKeyDown={keepPickerKeysLocal}
        className="max-h-[min(24rem,var(--radix-select-content-available-height))] w-72 min-w-0 max-w-[var(--radix-select-content-available-width)]"
      >
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            textValue={option.label}
            className="[overflow-wrap:anywhere]"
          >
            {option.label}
            {option.detail && (
              <span className="block font-mono text-xs text-muted-foreground">{option.detail}</span>
            )}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function HeaderTrackSwitcher(props: HeaderTrackSwitcherProps) {
  const target = useContext(HeaderTrackTarget);
  if (target === null || !props.options.length) return null;
  return target ? (
    createPortal(<PortalTrackSelect {...props} />, target)
  ) : (
    <TrackSelect {...props} />
  );
}
