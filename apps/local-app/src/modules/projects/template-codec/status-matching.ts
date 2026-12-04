interface PositionedStatus {
  label: string;
  position: number;
}

type StoredStatus = PositionedStatus & { id: string };
export type StatusIdResolver = (label: string) => string | undefined;
export const ARCHIVE_STATUS_LABEL = 'Archive';

function trimmedLabel(label: string): string {
  return label.trim();
}

export function statusLabelKey(label: string): string {
  return trimmedLabel(label).toLowerCase();
}

export function bindStatuses<Incoming extends PositionedStatus, Existing extends StoredStatus>(
  incoming: readonly Incoming[],
  existing: readonly Existing[],
) {
  const bindings = [...incoming]
    .sort((a, b) => a.position - b.position)
    .map<{ status: Incoming; existing: Existing | undefined }>((status) => ({
      status,
      existing: undefined,
    }));
  const existingDescending = [...existing].sort((a, b) => b.position - a.position);
  const boundIds = new Set<string>();

  for (const key of [trimmedLabel, statusLabelKey]) {
    const candidates = new Map<string, Existing[]>();
    for (const status of existingDescending) {
      if (boundIds.has(status.id)) continue;
      const label = key(status.label);
      const matches = candidates.get(label) ?? [];
      matches.push(status);
      candidates.set(label, matches);
    }

    for (const binding of bindings) {
      if (binding.existing) continue;
      const match = candidates.get(key(binding.status.label))?.pop();
      if (match) {
        binding.existing = match;
        boundIds.add(match.id);
      }
    }
  }

  const unmatched = existingDescending.filter(({ id }) => !boundIds.has(id)).reverse();
  return { bindings, unmatched };
}

function indexStatusLabels<Status extends PositionedStatus>(statuses: readonly Status[]) {
  const exact = new Map<string, Status>();
  const folded = new Map<string, Status>();
  for (const status of [...statuses].sort((a, b) => a.position - b.position)) {
    const label = trimmedLabel(status.label);
    const key = statusLabelKey(status.label);
    if (!exact.has(label)) exact.set(label, status);
    if (!folded.has(key)) folded.set(key, status);
  }
  return (label: string): Status | undefined =>
    exact.get(trimmedLabel(label)) ?? folded.get(statusLabelKey(label));
}

export function createStatusReferenceResolver<Status extends PositionedStatus>(
  incoming: readonly Status[],
  unmatched: readonly (Status & StoredStatus)[] = [],
  mappings: Readonly<Record<string, string>> = {},
) {
  const resolveIncoming = indexStatusLabels(incoming);
  const resolveRetained = indexStatusLabels(
    unmatched.filter(({ id }) => !Object.hasOwn(mappings, id)),
  );
  return {
    resolveIncoming,
    resolve: (label: string): Status | undefined =>
      resolveIncoming(label) ?? resolveRetained(label),
  };
}
