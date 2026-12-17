import { GitBranch } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/ui/components/ui/button';
import { saveTrackSelection } from '@/ui/lib/tracks';
import type { Epic } from './types';

interface EpicTrackButtonProps {
  epic: Pick<Epic, 'projectId' | 'trackId'>;
  name: string;
}

export function EpicTrackButton({ epic, name }: EpicTrackButtonProps) {
  const navigate = useNavigate();
  const { projectId, trackId } = epic;
  if (!trackId) return null;

  const label = `Open ${name} in Chat`;
  return (
    <Button
      type="button"
      variant="link"
      className="h-6 min-w-0 max-w-full gap-1 rounded-md border border-primary/30 bg-primary/10 px-1.5 py-0 text-xs font-semibold text-foreground underline-offset-2 hover:bg-accent focus-visible:underline"
      aria-label={label}
      title={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        saveTrackSelection(projectId, trackId);
        navigate('/chat');
      }}
    >
      <GitBranch className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
      <span className="truncate">{name}</span>
    </Button>
  );
}
