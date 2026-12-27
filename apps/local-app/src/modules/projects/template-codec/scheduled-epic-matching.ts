import type { ScheduledEpic } from '../../storage/models/domain.models';
import type { ParsedTemplatePayload } from './template-section-codec';

type ScheduleTemplate = ParsedTemplatePayload['scheduledEpics'][number];

export function exportScheduleDefinition(
  schedule: ScheduledEpic,
  references: {
    templateStatusLabel: string | null;
    templateParentEpicTitle: string | null;
    templateAgentName: string | null;
  },
): ScheduleTemplate {
  return {
    name: schedule.name,
    cronExpression: schedule.cronExpression,
    timezone: schedule.timezone,
    enabled: schedule.enabled,
    titleTemplate: schedule.titleTemplate,
    descriptionTemplate: schedule.descriptionTemplate,
    ...references,
    templateTags: schedule.templateTags,
    allowOverlap: schedule.allowOverlap,
    missedRunPolicy: schedule.missedRunPolicy,
  };
}

export function scheduleNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Resolves a schedule's parent epic title to a Main epic id; a schedule cannot have a track parent.
 * The fingerprint and the write use it.
 */
export function scheduleParentIdResolver(
  epics: ReadonlyArray<{ id: string; title: string; trackId: string | null }>,
): (title: string | null | undefined) => string | null {
  const ids = new Map(
    epics.flatMap(({ id, title, trackId }) => (trackId ? [] : [[scheduleNameKey(title), id]])),
  );
  return (title) => (title ? (ids.get(scheduleNameKey(title)) ?? null) : null);
}

export function readScheduleParentTitles(
  schedules: readonly ScheduledEpic[],
  getEpic: (id: string) => { title: string },
): Map<string, string | null> {
  const titles = new Map<string, string | null>();
  for (const { templateParentEpicId } of schedules) {
    if (!templateParentEpicId || titles.has(templateParentEpicId)) continue;
    try {
      titles.set(templateParentEpicId, getEpic(templateParentEpicId).title);
    } catch {
      titles.set(templateParentEpicId, null);
    }
  }
  return titles;
}

function configurationKey(schedule: ScheduleTemplate): string {
  const config: ScheduleTemplate = {
    ...schedule,
    name: scheduleNameKey(schedule.name),
    descriptionTemplate: schedule.descriptionTemplate ?? null,
    templateStatusLabel: schedule.templateStatusLabel ?? null,
    templateParentEpicTitle: schedule.templateParentEpicTitle ?? null,
    templateAgentName: schedule.templateAgentName ?? null,
  };
  return JSON.stringify(Object.entries(config).sort(([a], [b]) => a.localeCompare(b)));
}

export function matchScheduledEpics(
  incoming: readonly ScheduleTemplate[],
  existing: {
    scheduledEpics: { items: ScheduledEpic[] };
    statuses: { items: ReadonlyArray<{ id: string; label: string }> };
    agents: { items: ReadonlyArray<{ id: string; name: string }> };
    scheduleParentTitles: ReadonlyMap<string, string | null>;
  },
): Map<number, ScheduledEpic> {
  const matches = new Map<number, ScheduledEpic>();
  const rows = existing.scheduledEpics.items;
  if (!incoming.length || !rows.length) return matches;

  const statuses = new Map(existing.statuses.items.map(({ id, label }) => [id, label]));
  const agents = new Map(existing.agents.items.map(({ id, name }) => [id, name]));
  const existingByName = new Map<string, ScheduledEpic[]>();
  const existingByConfig = new Map<string, ScheduledEpic[]>();
  for (const row of rows) {
    const name = scheduleNameKey(row.name);
    const key = configurationKey(
      exportScheduleDefinition(row, {
        templateStatusLabel: statuses.get(row.templateStatusId ?? '') ?? null,
        templateParentEpicTitle:
          existing.scheduleParentTitles.get(row.templateParentEpicId ?? '') ?? null,
        templateAgentName: agents.get(row.templateAgentId ?? '') ?? null,
      }),
    );
    addToGroup(existingByName, name, row);
    addToGroup(existingByConfig, key, row);
  }

  const incomingByName = new Map<string, number[]>();
  for (const [index, schedule] of incoming.entries()) {
    addToGroup(incomingByName, scheduleNameKey(schedule.name), index);
  }

  const claimed = new Map<string, number[]>();
  for (const [index, schedule] of incoming.entries()) {
    const name = scheduleNameKey(schedule.name);
    const sameName = existingByName.get(name);
    const candidates =
      sameName?.length === 1 && incomingByName.get(name)?.length === 1
        ? sameName
        : existingByConfig.get(configurationKey(schedule));
    if (candidates?.length !== 1) continue;

    const [row] = candidates;
    matches.set(index, row);
    addToGroup(claimed, row.id, index);
  }

  // An existing row cannot give its identity to multiple template entries.
  for (const indexes of claimed.values()) {
    if (indexes.length > 1) {
      for (const index of indexes) matches.delete(index);
    }
  }
  return matches;
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}
