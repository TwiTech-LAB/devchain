import { AlertCircle, CheckCircle2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { cn } from '@/ui/lib/utils';
import type { PresetAvailability } from '@/ui/lib/preset-validation';
import { dismissOnEscape } from './TrackOverlays';

export interface PresetChoices {
  presets: PresetAvailability[];
  activePreset: string | null;
  applying: boolean;
  onApply: (presetName: string) => void;
}

export function PresetDialog({
  onApply,
  open,
  onOpenChange,
  onCloseAutoFocus,
  ...choices
}: PresetChoices & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={dismissOnEscape(onOpenChange)}
        className="max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Agent presets</DialogTitle>
          <DialogDescription>Choose a preset to apply to Main.</DialogDescription>
        </DialogHeader>
        <PresetList
          {...choices}
          onApply={(name) => {
            onOpenChange(false);
            onApply(name);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function PresetList({ presets, activePreset, applying, onApply }: PresetChoices) {
  return (
    <div className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]">
      {presets.map(({ preset, available, missingConfigs }) => (
        <button
          key={preset.name}
          type="button"
          className={cn(
            'flex w-full items-start gap-2 rounded-md p-2 text-left',
            activePreset === preset.name
              ? 'bg-selected text-selected-foreground'
              : 'enabled:hover:bg-accent',
          )}
          disabled={!available || applying}
          onClick={() => onApply(preset.name)}
        >
          {available ? (
            <CheckCircle2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-status-ok" />
          ) : (
            <AlertCircle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-status-warn" />
          )}
          <span className="min-w-0 flex-1">
            {preset.name}
            {missingConfigs.map(({ agentName, configName, reason }) => (
              <span
                key={JSON.stringify([agentName, configName])}
                className="block text-xs text-muted-foreground"
              >
                {reason === 'agent_not_found' ? 'Missing agent' : 'Missing configuration'} ·{' '}
                {agentName} → {configName}
              </span>
            ))}
          </span>
          {activePreset === preset.name && <span className="text-xs">Active</span>}
        </button>
      ))}
    </div>
  );
}
