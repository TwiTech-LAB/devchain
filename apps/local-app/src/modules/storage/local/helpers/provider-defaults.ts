import { DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON } from '@devchain/shared';

export function getProviderDefaults(name: string) {
  const isClaude = name.toLowerCase() === 'claude';
  return {
    autoCompactThreshold: isClaude ? 85 : null,
    claudeLaunchSettingsJson: isClaude ? DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON : null,
  };
}
