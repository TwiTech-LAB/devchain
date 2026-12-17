const systemGroup = {
  label: 'System',
  items: [
    { key: 'operator-mcp', label: 'Operator MCP', description: 'Local, public and OAuth access' },
    { key: 'checks', label: 'Checks', description: 'Verify tools and providers' },
    { key: 'memory', label: 'Memory', description: 'Inspect memory and caches' },
  ],
} as const;

const sectionGroups = [
  {
    label: 'Sessions',
    items: [
      { key: 'general', label: 'General', description: 'Choose the initial prompt' },
      { key: 'terminal', label: 'Terminal', description: 'Input, scrollback and idle time' },
      { key: 'skills', label: 'Skills', description: 'Sync skills at startup' },
    ],
  },
  {
    label: 'Communication',
    items: [
      { key: 'messaging', label: 'Messaging', description: 'Group and deliver messages' },
      { key: 'events', label: 'Events', description: 'Edit assignment notifications' },
    ],
  },
  {
    label: 'Access & integrations',
    items: [
      {
        key: 'integrations',
        label: 'Integrations',
        description: 'Find ClickUp and Jira connections',
      },
      { key: 'vault', label: 'Vault', description: 'Set up or unlock the Vault' },
    ],
  },
] as const;

export const settingsGroups = [systemGroup, ...sectionGroups] as const;
export type SettingsItem = (typeof settingsGroups)[number]['items'][number];
export type SettingsKey = SettingsItem['key'];
const sections = sectionGroups.flatMap<SettingsItem>((group) => group.items);

export const mcpMethods = ['local', 'public', 'oauth', 'advanced'] as const;
export type McpMethod = (typeof mcpMethods)[number];
type SettingsLocation = { search: string; hash: string };

export function getMcpMethod(params: URLSearchParams): McpMethod {
  const value = params.get('mcp');
  return mcpMethods.find((method) => method === value) ?? 'local';
}

function href(params: URLSearchParams, hash: string) {
  return '/settings' + (params.size ? '?' + params.toString() : '') + hash;
}

export function resolveSettings({ search, hash }: SettingsLocation) {
  const params = new URLSearchParams(search);
  const section = params.get('section');
  if (section === null) return { item: null };
  const system = section === 'system';
  const key = system ? (params.get('tab') ?? 'checks') : section;
  const candidates: readonly SettingsItem[] = system ? systemGroup.items : sections;
  const item = candidates.find((entry) => entry.key === key);
  if (!item) {
    const fallback = system ? 'checks' : 'general';
    params.set(system ? 'tab' : 'section', fallback);
    if (!system) params.delete('tab');
    params.delete('mcp');
    return {
      item: candidates.find((entry) => entry.key === fallback)!,
      correction: href(params, hash),
    };
  }
  if (key !== 'operator-mcp') return { item };
  const method = getMcpMethod(params);
  if (params.has('mcp') && params.get('mcp') !== method) {
    params.set('mcp', method);
    return { item, method, correction: href(params, hash) };
  }
  return { item, method };
}

export function settingsHref(location: SettingsLocation, key: SettingsKey | null) {
  const params = new URLSearchParams(location.search);
  params.delete('tab');
  params.delete('mcp');
  if (key === null) params.delete('section');
  else if (systemGroup.items.some((tab) => tab.key === key)) {
    params.set('section', 'system');
    if (key !== 'checks') params.set('tab', key);
  } else params.set('section', key);
  return href(params, location.hash);
}

export function mcpHref(location: SettingsLocation, method: McpMethod): string {
  const params = new URLSearchParams(location.search);
  params.set('section', 'system');
  params.set('tab', 'operator-mcp');
  params.set('mcp', method);
  return href(params, location.hash);
}
