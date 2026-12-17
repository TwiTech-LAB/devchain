import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { Button } from '@/ui/components/ui/button';
import { Badge } from '@/ui/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/ui/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/ui/components/ui/alert';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { CheckCircle2, XCircle, AlertTriangle, RefreshCw, Loader2 } from 'lucide-react';
import { fetchPreflightChecks, type PreflightStatus } from '@/ui/lib/preflight';
import { TONE_CLASSES } from '@/ui/lib/status-tone';
import { CopyField } from './operator-mcp/ConnectionFields';
import type { NewToken } from './operator-mcp/useOperatorActions';
import { useOperatorConnection } from './operator-mcp/useOperatorConnection';

const STATUS_BADGE_CLASSES: Record<PreflightStatus, string> = {
  pass: TONE_CLASSES.ok,
  warn: TONE_CLASSES.warn,
  fail: TONE_CLASSES.error,
};

function getStatusIcon(status: PreflightStatus) {
  switch (status) {
    case 'pass':
      return <CheckCircle2 className="h-5 w-5 text-status-ok" />;
    case 'fail':
      return <XCircle className="h-5 w-5 text-destructive" />;
    case 'warn':
      return <AlertTriangle className="h-5 w-5 text-status-warn" />;
    default:
      return null;
  }
}

export function ChecksSection() {
  const { selectedProject } = useSelectedProject();
  const projectPath = selectedProject?.rootPath;

  const {
    data: preflightResult,
    refetch: refetchPreflight,
    isLoading: preflightLoading,
    isRefetching,
  } = useQuery({
    queryKey: ['preflight', projectPath ?? 'global'],
    queryFn: () => fetchPreflightChecks(projectPath),
    refetchInterval: 60000,
    staleTime: 60000,
  });

  return (
    <Card className="[overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>System Preflight Checks</CardTitle>
            <CardDescription>
              Verify that all required dependencies and configurations are correct
            </CardDescription>
            {selectedProject && (
              <p className="mt-2 text-xs text-muted-foreground">
                Target project:{' '}
                <span className="font-semibold text-foreground">{selectedProject.name}</span>
                <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                  {selectedProject.rootPath}
                </span>
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to="/providers">Manage providers</Link>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => refetchPreflight()}
              disabled={isRefetching}
            >
              {isRefetching ? (
                <Loader2 aria-hidden="true" className="h-4 w-4 mr-2 motion-safe:animate-spin" />
              ) : (
                <RefreshCw aria-hidden="true" className="h-4 w-4 mr-2" />
              )}
              Refresh
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {preflightLoading && (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            <span className="ml-2 text-muted-foreground">Running preflight checks...</span>
          </div>
        )}

        {preflightResult && (
          <div className="space-y-4">
            {/* Overall Status */}
            <Alert variant={preflightResult.overall === 'fail' ? 'destructive' : 'default'}>
              {getStatusIcon(preflightResult.overall)}
              <AlertTitle>Overall Status: {preflightResult.overall.toUpperCase()}</AlertTitle>
              <AlertDescription>
                {preflightResult.overall === 'pass' && 'All systems operational'}
                {preflightResult.overall === 'warn' && 'Some checks have warnings'}
                {preflightResult.overall === 'fail' &&
                  'Some checks failed. Session launch will be blocked.'}
              </AlertDescription>
            </Alert>

            {/* Individual Checks */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                System Checks
              </h3>
              {preflightResult.checks.map((check) => (
                <Card
                  key={check.name}
                  className={
                    check.status === 'fail'
                      ? 'border-destructive'
                      : check.status === 'warn'
                        ? 'border-status-warn'
                        : 'border-status-ok'
                  }
                >
                  <CardContent className="pt-4">
                    <div className="flex flex-wrap items-start gap-3">
                      <div className="mt-0.5">{getStatusIcon(check.status)}</div>
                      <div className="min-w-[min(100%,8rem)] flex-1">
                        <h4 className="font-semibold mb-1">{check.name}</h4>
                        <p className="text-sm text-muted-foreground mb-2">{check.message}</p>
                        {check.details && (
                          <div className="text-xs bg-muted p-2 rounded font-mono">
                            {check.details}
                          </div>
                        )}
                        {check.remediation && (
                          <div className="mt-2 text-xs text-muted-foreground">
                            <strong>How to fix:</strong> {check.remediation}
                          </div>
                        )}
                      </div>
                      <Badge variant="outline" className={STATUS_BADGE_CLASSES[check.status]}>
                        {check.status.toUpperCase()}
                      </Badge>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>

            {/* Provider Checks */}
            {preflightResult.providers && preflightResult.providers.length > 0 && (
              <div className="space-y-3 mt-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                    Provider Checks
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {preflightResult.providers.length} provider
                    {preflightResult.providers.length !== 1 ? 's' : ''} configured
                  </p>
                </div>
                {preflightResult.providers.map((provider) => (
                  <Card
                    key={provider.id}
                    className={
                      provider.status === 'fail'
                        ? 'border-destructive'
                        : provider.status === 'warn'
                          ? 'border-status-warn'
                          : 'border-status-ok'
                    }
                  >
                    <CardContent className="pt-4">
                      <div className="flex flex-wrap items-start gap-3">
                        <div className="mt-0.5">{getStatusIcon(provider.status)}</div>
                        <div className="min-w-[min(100%,8rem)] flex-1 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="font-semibold">{provider.name}</h4>
                            <Badge
                              variant="outline"
                              className={STATUS_BADGE_CLASSES[provider.status]}
                            >
                              {provider.status.toUpperCase()}
                            </Badge>
                          </div>
                          {provider.binPath && (
                            <div className="text-xs bg-muted p-2 rounded font-mono">
                              {provider.binPath}
                            </div>
                          )}
                          <div className="flex flex-col gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge
                                variant="outline"
                                className={STATUS_BADGE_CLASSES[provider.binaryStatus]}
                              >
                                Binary {provider.binaryStatus.toUpperCase()}
                              </Badge>
                              <span className="text-sm text-muted-foreground">
                                {provider.binaryMessage}
                              </span>
                            </div>
                            {provider.mcpStatus && (
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge
                                  variant="outline"
                                  className={STATUS_BADGE_CLASSES[provider.mcpStatus]}
                                >
                                  MCP {provider.mcpStatus.toUpperCase()}
                                </Badge>
                                <span className="text-sm text-muted-foreground">
                                  {provider.mcpMessage ?? 'MCP not required.'}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            <p className="text-xs text-muted-foreground mt-4">
              Last checked: {new Date(preflightResult.timestamp).toLocaleString()}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

interface TokenDialogProps {
  created: NewToken;
  publicSelected: boolean;
  onClose: () => void;
  onSetup: () => void;
}

export function TokenDialog(props: TokenDialogProps) {
  return props.created.source === 'proxy' ? (
    <TokenContent {...props} />
  ) : (
    <PublicTokenDialog {...props} />
  );
}

function PublicTokenDialog(props: TokenDialogProps) {
  const { config, url, linkError } = useOperatorConnection();
  const settings = config.data;
  let message = 'Waiting for DevChain Cloud';
  if (config.error || linkError) message = 'Could not load the current public link. Retrying…';
  else if (settings?.publicStatus === 'connecting') message = 'Connecting to DevChain Cloud…';
  else if (settings?.publicEnableBlocker === 'not-signed-in')
    message = 'Sign in on this PC to reconnect.';
  else if (settings?.publicEnableBlocker === 'unsupported')
    message = 'Update DevChain Cloud to use Public access.';
  else if (settings && (!settings.publicEnabled || !settings.tokenAccessEnabled))
    message = 'The public link is off.';
  else if (settings && settings.tokenCreatedAt !== props.created.tokenCreatedAt)
    message = 'The access token changed. Check your settings before connecting.';
  else if (url) return <TokenContent {...props} url={url} />;
  return <TokenContent {...props} message={message} />;
}

function TokenContent({
  created,
  publicSelected,
  onClose,
  onSetup,
  url,
  message,
}: TokenDialogProps & { url?: string; message?: string }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl grid-cols-[minmax(0,1fr)]">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle className="flex items-center gap-2">
            {url && <CheckCircle2 aria-hidden className="h-6 w-6 shrink-0 text-status-ok" />}
            {url ? 'Public access is ready' : 'New Operator MCP token'}
          </DialogTitle>
          <DialogDescription>
            {url
              ? 'Copy the server URL and access token into your MCP client.'
              : 'Copy this access token into your MCP client.'}
          </DialogDescription>
        </DialogHeader>
        {message && (
          <p className="text-sm text-muted-foreground" role="status">
            {message}
          </p>
        )}
        {url && (
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Server URL</h3>
            <CopyField key={publicSelected ? 'public' : 'away'} publicUrl value={url} kind="URL" />
          </div>
        )}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Access token</h3>
          <CopyField value={created.token} kind="token" />
        </div>
        <Alert role="note" variant="warn" className="bg-status-warn/10">
          <AlertTriangle className="h-4 w-4" aria-hidden />
          <AlertDescription>Save this token now. You can only see it once.</AlertDescription>
        </Alert>
        <DialogFooter className="gap-y-2">
          {url && (
            <Button variant="outline" onClick={onSetup}>
              Client setup
            </Button>
          )}
          <DialogClose asChild>
            <Button>Done</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
