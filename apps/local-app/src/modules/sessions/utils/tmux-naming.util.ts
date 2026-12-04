export function buildTmuxSessionName(
  projectName: string,
  epicId: string | null,
  agentId: string,
  sessionId: string,
): string {
  const projectSlug = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  const shortEpic = epicId === 'independent' ? epicId : (epicId?.slice(0, 8) ?? 'independent');
  const shortAgent = agentId.slice(0, 8);
  const shortSession = sessionId.slice(0, 8);
  return `devchain_${projectSlug}_${shortEpic}_${shortAgent}_${shortSession}`;
}
