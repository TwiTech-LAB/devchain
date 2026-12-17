// tmux renders its PID, $session_id and session_created (Unix seconds) in decimal.
// Pane IDs and pane PIDs can change while this session remains live.
export function isGuestSessionIdentity(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const fields = /^([1-9]\d*) \$(0|[1-9]\d*) ([1-9]\d*)$/.exec(value);
  return (
    !!fields &&
    Number(fields[1]) <= 0x7fffffff &&
    Number.isSafeInteger(Number(fields[2])) &&
    Number.isSafeInteger(Number(fields[3]))
  );
}
