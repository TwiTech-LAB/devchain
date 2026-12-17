import { useState, type ReactNode } from 'react';
import { KeyRound } from 'lucide-react';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Button } from '@/ui/components/ui/button';
import { useConfirmationFocus } from './useConfirmationFocus';
import type { NewToken, OperatorActions } from './useOperatorActions';

const confirmations = {
  replace: {
    title: 'Replace token?',
    description:
      'The current token will stop working. Update every client using the public link or your custom HTTPS proxy with the new token.',
    confirmText: 'Replace token',
  },
  remove: {
    title: 'Remove token?',
    description:
      'This disables the public link and custom HTTPS proxy. Public access keeps its current setting and approved encrypted devices keep their access.',
    confirmText: 'Remove token',
  },
};

export function TokenCard({
  settings: { hasToken, tokenCreatedAt },
  busy,
  actions,
  source,
}: {
  settings: OperatorMcpConfig;
  busy: boolean;
  actions: OperatorActions['token'];
  source: NewToken['source'];
}) {
  const [action, setAction] = useState<keyof typeof confirmations>('replace');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus(() => setConfirmOpen(false));
  let status: ReactNode = hasToken ? 'Token active' : 'No token';
  if (hasToken && tokenCreatedAt) {
    status = (
      <>
        Created <time dateTime={tokenCreatedAt}>{new Date(tokenCreatedAt).toLocaleString()}</time>
      </>
    );
  }

  function confirm(next: keyof typeof confirmations, button: HTMLButtonElement) {
    trigger.current = button;
    setAction(next);
    setConfirmOpen(true);
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h4 ref={heading} tabIndex={-1} className="flex items-center gap-2 font-medium">
          <KeyRound className="h-4 w-4" aria-hidden />
          Access token
        </h4>
        <span className="text-muted-foreground">{status}</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={(event) => {
            if (hasToken) confirm('replace', event.currentTarget);
            else actions.create(true, source);
          }}
        >
          {hasToken ? 'Replace token' : 'Create token'}
        </Button>
        {hasToken && source === 'proxy' && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={(event) => confirm('remove', event.currentTarget)}
          >
            Remove token
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onCloseAutoFocus={onCloseAutoFocus}
        onConfirm={action === 'replace' ? () => actions.create(false, source) : actions.remove}
        confirmDisabled={busy || !hasToken}
        variant="destructive"
        {...confirmations[action]}
      />
    </div>
  );
}
