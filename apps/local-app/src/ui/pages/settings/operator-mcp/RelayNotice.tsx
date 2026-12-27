import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { Alert, AlertDescription } from '@/ui/components/ui/alert';

function Time({ at }: { at: string }) {
  const time = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return <time dateTime={at}>{time}</time>;
}

/** What the relay of Home cannot do now. It gives no advice to sign in, because that never helps. */
export function RelayNotice({
  settings,
  role = 'status',
}: {
  settings: OperatorMcpConfig;
  role?: 'status' | 'note';
}) {
  const { publicRelay: relay, publicEnabled, claimedHost } = settings;
  if (!relay || claimedHost) return null;
  const { problem, endsAt, changeWaits } = relay;
  const isDown = problem === 'sign-in-unreachable';
  // With Public access off, an open tunnel serves only the phone. It has nothing to tell here.
  if (isDown && endsAt && !publicEnabled) return null;
  return (
    <Alert role={role} variant="warn">
      <AlertDescription className="space-y-2">
        {problem === 'server-too-old' && (
          <p>
            The relay server is too old for this version of DevChain. Update the server. You stay
            signed in.
          </p>
        )}
        {isDown && endsAt && (
          <p>
            The DevChain sign-in service is not reachable. Connected apps can keep working until
            about <Time at={endsAt} />. If this connection drops or you restart DevChain, it comes
            back only when the service works again. You can remove access at any time. New VMs,
            helpers and wider access start when the service is back. The same is true for new
            projects in connected apps. You stay signed in.
          </p>
        )}
        {isDown && !endsAt && (
          <p>
            The relay is paused until the sign-in service is back. You stay signed in. Local work
            continues.
          </p>
        )}
        {changeWaits && (
          <p>
            Your change is saved here. Access that you removed has ended.{' '}
            {isDown
              ? 'New access starts when the sign-in service is back.'
              : 'New access starts when the sign-in service has confirmed it. After many quick changes, this can take up to about a minute.'}{' '}
            Everything else keeps working.
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}
