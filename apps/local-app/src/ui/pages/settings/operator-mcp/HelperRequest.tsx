import type { PendingOperatorHelper } from '@/modules/events/catalog/operator.helper';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';
import { Button } from '@/ui/components/ui/button';
import { DialogFooter } from '@/ui/components/ui/dialog';
import { useOperatorHelperDecision } from '@/ui/hooks/useOperatorHelperDecision';

function HelperRequestDetails({ request }: { request: PendingOperatorHelper }) {
  const createdAt = new Date(request.createdAt);
  return (
    <dl className="space-y-2 text-sm">
      <div>
        <dt className="text-muted-foreground">Label reported by the machine</dt>
        <dd className="break-words font-medium">{request.label}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Client IP</dt>
        <dd>{request.clientIp ?? 'Unavailable'}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Requested</dt>
        <dd>
          <time dateTime={createdAt.toISOString()}>{createdAt.toLocaleString()}</time>
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Safety code</dt>
        <dd>
          <code className="font-semibold tabular-nums" translate="no">
            {request.safetyCode}
          </code>
        </dd>
      </div>
    </dl>
  );
}

export function HelperRequest({
  request,
  inDialog = false,
  onAlreadyDecided,
}: {
  request: PendingOperatorHelper;
  inDialog?: boolean;
  onAlreadyDecided?: (pendingId: string) => void;
}) {
  const decision = useOperatorHelperDecision(onAlreadyDecided);
  const Actions = inDialog ? DialogFooter : 'div';
  return (
    <>
      <HelperRequestDetails request={request} />
      {!inDialog && (
        <p className="text-sm text-muted-foreground">
          This helper gets Operator MCP access to every project on home and its VMs.
        </p>
      )}
      {decision.error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{decision.error.message}</AlertDescription>
        </Alert>
      )}
      <Actions className={inDialog ? undefined : 'flex flex-wrap gap-2'}>
        <Button
          size={inDialog ? 'default' : 'sm'}
          variant="outline"
          disabled={decision.isPending}
          onClick={() => decision.mutate({ pendingId: request.pendingId, action: 'deny' })}
        >
          Deny
        </Button>
        <Button
          size={inDialog ? 'default' : 'sm'}
          disabled={decision.isPending}
          onClick={() => decision.mutate({ pendingId: request.pendingId, action: 'approve' })}
        >
          Approve
        </Button>
      </Actions>
    </>
  );
}
