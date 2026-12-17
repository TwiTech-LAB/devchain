export function forceSyncCopyBlocksCancel(operation: {
  state: string;
  details: Record<string, unknown>;
  steps: readonly {
    id: string;
    state: string;
    startedAt?: string | null;
    error: { code: string | null } | null;
  }[];
}): boolean {
  const { details } = operation;
  if (details.forceSyncCopyStarted === true || details.forceSyncSharesMayBeRemoved === true)
    return true;

  const copy = operation.steps.find((step) => step.id === 'force_copy');
  if (!copy || (copy.startedAt == null && (copy.state === 'pending' || copy.state === 'skipped')))
    return false;

  // An active attempt can still enter the handoff. Only a settled refusal can
  // prove that recovery will run without racing the copy.
  const code = copy.error?.code;
  return !(
    operation.state === 'failed' &&
    copy.state === 'failed' &&
    details.forceSyncCopyStarted === false &&
    (code === 'LANES_EXIST' || code === 'LANES_UNKNOWN')
  );
}
