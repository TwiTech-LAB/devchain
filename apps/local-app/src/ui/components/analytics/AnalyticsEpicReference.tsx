import { Link } from 'react-router-dom';
import { shortEpicId } from '@/ui/lib/analytics';

export function EpicReference({
  epicId,
  title,
  deleted,
}: {
  epicId: string;
  title: string | null;
  deleted: boolean;
}) {
  if (deleted || title === null)
    return (
      <span>
        <span className="font-mono">{shortEpicId(epicId)}</span>
        {deleted && ' · removed from Board'}
      </span>
    );
  return (
    <Link
      to={`/epics/${epicId}`}
      className="hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {title}
    </Link>
  );
}
