import { dismissOnEscape } from './TrackOverlays';
import { Button } from '@/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/components/ui/dialog';
import { Loader2 } from 'lucide-react';
import { McpConfigurationModal } from '@/ui/components/shared/McpConfigurationModal';
import type { PendingLaunchAgent } from '@/ui/hooks/useChatSessionControls';

interface SessionLifecycleModalsProps {
  terminateConfirm: { agentId: string; sessionId: string } | null;
  setTerminateConfirm: (confirm: { agentId: string; sessionId: string } | null) => void;
  terminateAllConfirm: boolean;
  onStopCloseAutoFocus: (event: Event) => void;
  setTerminateAllConfirm: (confirm: boolean) => void;
  mcpModalOpen: boolean;
  setMcpModalOpen: (open: boolean) => void;
  onlineCount: number;
  pendingLaunchAgent: PendingLaunchAgent | null;
  setPendingLaunchAgent: (agent: PendingLaunchAgent | null) => void;
  projectRootPath?: string;
  projectName?: string;
  trackName?: string;
  mcpEndpoint?: string | null;
  hasSelectedProject: boolean;
  onTerminateSession: (agentId: string, sessionId: string) => Promise<void>;
  onTerminateAllAgents: () => Promise<void>;
  onMcpConfigured: () => Promise<void>;
  onVerifyMcp: () => Promise<boolean>;
  launchingAgentIds: Record<string, boolean>;
  terminatingAll: boolean;
}

export function SessionLifecycleModals({
  terminateConfirm,
  setTerminateConfirm,
  terminateAllConfirm,
  onStopCloseAutoFocus,
  setTerminateAllConfirm,
  mcpModalOpen,
  setMcpModalOpen,
  onlineCount,
  pendingLaunchAgent,
  setPendingLaunchAgent,
  projectRootPath,
  projectName,
  trackName,
  mcpEndpoint,
  hasSelectedProject,
  onTerminateSession,
  onTerminateAllAgents,
  onMcpConfigured,
  onVerifyMcp,
  launchingAgentIds,
  terminatingAll,
}: SessionLifecycleModalsProps) {
  const singleSession = onlineCount === 1;

  return (
    <>
      <Dialog
        open={Boolean(terminateConfirm)}
        onOpenChange={(open) => {
          if (!open) setTerminateConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Terminate session?</DialogTitle>
            <DialogDescription>
              This will stop the agent&apos;s current session. You can launch again afterward.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTerminateConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (terminateConfirm) {
                  void onTerminateSession(terminateConfirm.agentId, terminateConfirm.sessionId);
                }
              }}
              disabled={
                !terminateConfirm ||
                Boolean(launchingAgentIds[terminateConfirm.agentId]) ||
                !hasSelectedProject
              }
            >
              {terminateConfirm && launchingAgentIds[terminateConfirm.agentId] ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Terminating...
                </>
              ) : (
                'Terminate'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={terminateAllConfirm}
        onOpenChange={terminatingAll ? undefined : setTerminateAllConfirm}
      >
        <DialogContent
          onKeyDown={terminatingAll ? undefined : dismissOnEscape(setTerminateAllConfirm)}
          onCloseAutoFocus={onStopCloseAutoFocus}
        >
          <DialogHeader>
            <DialogTitle>Terminate all sessions?</DialogTitle>
            <DialogDescription>
              This will stop{' '}
              {singleSession
                ? '1 running agent session'
                : `all ${onlineCount} running agent sessions`}{' '}
              in <strong className="[overflow-wrap:anywhere]">{trackName ?? 'Main'}</strong>. You
              can launch {singleSession ? 'it' : 'them'} again afterward.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setTerminateAllConfirm(false)}
              disabled={terminatingAll}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={onTerminateAllAgents}
              disabled={terminatingAll || onlineCount === 0}
            >
              {terminatingAll ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Terminating...
                </>
              ) : (
                'Terminate All'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {pendingLaunchAgent && (
        <McpConfigurationModal
          open={mcpModalOpen}
          onOpenChange={(open) => {
            setMcpModalOpen(open);
            if (!open) {
              setPendingLaunchAgent(null);
            }
          }}
          providerId={pendingLaunchAgent.providerId}
          providerName={pendingLaunchAgent.providerName}
          projectPath={projectRootPath}
          projectName={projectName}
          trackName={trackName}
          mcpEndpoint={mcpEndpoint}
          onConfigured={onMcpConfigured}
          onVerify={onVerifyMcp}
        />
      )}
    </>
  );
}
