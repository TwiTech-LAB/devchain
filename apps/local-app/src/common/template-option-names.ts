export function findTemplateOptionNameCollisions(names: readonly string[]): string[][] {
  const namesByKey = new Map<string, string[]>();
  for (const name of names) {
    const key = name.trim().toLowerCase();
    const group = namesByKey.get(key);
    if (group) group.push(name);
    else namesByKey.set(key, [name]);
  }
  return [...namesByKey.values()].filter((group) => group.length > 1);
}

export function describeTemplateOptionNameCollision(profileName: string, configNames: string[]) {
  const names = configNames.map((name) => JSON.stringify(name)).join(', ');
  return `Profile ${JSON.stringify(profileName)} has options with the same name (${names}). Give each option a unique name.`;
}
