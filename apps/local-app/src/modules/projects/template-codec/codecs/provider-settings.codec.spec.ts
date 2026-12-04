import { buildProviderSettings, type ProviderExportRow } from './provider-settings.codec';

describe('buildProviderSettings', () => {
  it('emits only current provider-setting fields', () => {
    const provider: ProviderExportRow & { claudeLaunchSettingsJson: string } = {
      id: 'provider-1',
      name: 'claude',
      autoCompactThreshold: 95,
      claudeLaunchSettingsJson: '{"statusLine":{"type":"command"}}',
      env: { KEEP: 'value' },
    };

    const result = buildProviderSettings(new Map([[provider.id, provider]]));

    expect(result).toEqual([{ name: 'claude', autoCompactThreshold: 95 }]);
    expect(result[0]).not.toHaveProperty('claudeLaunchSettingsJson');
    expect(result[0]).not.toHaveProperty('env');
  });

  it('emits no row for a provider that only has env', () => {
    const provider: ProviderExportRow = {
      id: 'provider-2',
      name: 'claude',
      autoCompactThreshold: null,
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'real-token' },
    };

    expect(buildProviderSettings(new Map([[provider.id, provider]]))).toEqual([]);
  });
});
