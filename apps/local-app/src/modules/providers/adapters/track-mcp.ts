import { ValidationError } from '../../../common/errors/error-types';
import { TRACK_MCP_SESSION_HEADER } from '../../../common/track-mcp';
import { isSessionForkCapable } from './capabilities/type-guards';
import { assertTrackOptions, beforePrompt } from './fork-destination';
import { isRecord } from './plugin-catalog.utils';
import { isOpencodeV2 } from './opencode-cli-version';
import { mergeOpencodeConfigContent } from './opencode-config-content';
import type { TrackMcpPolicy, ProviderAdapter } from './provider-adapter.interface';

export function trackMcpUnavailable(message: string): ValidationError {
  return new ValidationError(message, { code: 'TRACK_MCP_UNAVAILABLE' });
}

export function requireTrackLaunch(
  adapter: ProviderAdapter,
  profileArgs: readonly string[],
): TrackMcpPolicy {
  const policy = adapter.trackMcp;
  if (!policy) throw trackMcpUnavailable('This provider cannot bind MCP calls to a track session.');
  if (policy.conflicts(beforePrompt([...profileArgs]))) {
    throw trackMcpUnavailable('The provider profile conflicts with session-bound DevChain MCP.');
  }
  if (isSessionForkCapable(adapter)) assertTrackOptions(adapter, [...profileArgs]);
  return policy;
}

export function assertTrackMcpVersion(policy: TrackMcpPolicy | undefined, version?: string) {
  if (policy?.supportsVersion && !policy.supportsVersion(version ?? '')) {
    throw trackMcpUnavailable('The installed CLI cannot bind MCP calls to the forked track.');
  }
}

function httpConfig(url: string, servers: Record<string, unknown> = {}) {
  return JSON.stringify({
    mcpServers: {
      ...servers,
      devchain: {
        type: 'http',
        url,
        headers: { [TRACK_MCP_SESSION_HEADER]: '${DEVCHAIN_SESSION_ID}' },
      },
    },
  });
}

// Claude can ignore a second --mcp-config. Compose one inline map and refuse configurations
// whose contents or precedence we cannot verify at launch.
function claudeServers(args: string[]) {
  const index = args.findIndex((arg) => /^--mcp-config(?:=|$)/.test(arg));
  if (index < 0) return { argv: args, servers: {} };
  const count = args[index] === '--mcp-config' ? 2 : 1;
  const raw = count === 2 ? args[index + 1] : args[index].slice('--mcp-config='.length);
  const rest = args.slice(index + count);
  if (
    !raw ||
    (rest.length > 0 && !rest[0].startsWith('-')) ||
    rest.some((arg) => /^--mcp-config(?:=|$)/.test(arg))
  )
    return null;
  try {
    const config: unknown = JSON.parse(raw);
    if (
      !isRecord(config) ||
      !isRecord(config.mcpServers) ||
      Object.keys(config).length !== 1 ||
      'devchain' in config.mcpServers
    )
      return null;
    return { argv: [...args.slice(0, index), ...rest], servers: config.mcpServers };
  } catch {
    return null;
  }
}

export const claudeTrackMcp: TrackMcpPolicy = {
  registration: 'launch',
  conflicts: (args) =>
    !claudeServers(args) || args.some((arg) => /^--(?:remote|teleport|safe-mode)(?:=|$)/.test(arg)),
  apply: (url, args) => {
    const options = beforePrompt(args.argv);
    const profile = claudeServers(options);
    if (!profile)
      throw trackMcpUnavailable('Cannot combine the profile MCP servers with the track launch.');
    return {
      ...args,
      argv: [
        '--mcp-config=' + httpConfig(url, profile.servers),
        ...profile.argv,
        ...args.argv.slice(options.length),
      ],
    };
  },
};

export const codexTrackMcp: TrackMcpPolicy = {
  registration: 'launch',
  conflicts: (args) =>
    args.some(
      (arg) =>
        /^--remote(?:=|$)/.test(arg) ||
        /^(?:(?:--config=|-c)=?)?mcp_servers(?:\s*=|\.["']?devchain["']?(?:\.|\s*=))/.test(arg),
    ),
  apply: (url, args) => {
    // Interactive resume ignores MCP configuration placed before the subcommand.
    const argv = [...args.argv];
    argv.splice(
      argv[0] === 'resume' ? 1 : 0,
      0,
      '-c',
      `mcp_servers.devchain={url=${JSON.stringify(url)},env_http_headers={"${TRACK_MCP_SESSION_HEADER}"="DEVCHAIN_SESSION_ID"}}`,
    );
    if (!beforePrompt(args.argv).includes('--no-daemon')) argv.unshift('--no-daemon');
    return { ...args, argv };
  },
};

export const copilotTrackMcp: TrackMcpPolicy = {
  registration: 'launch',
  conflicts: (args) =>
    args.some(
      (arg, i) =>
        /^--remote(?:=|$)/.test(arg) ||
        /^--disable-mcp-server=devchain$/i.test(arg) ||
        (arg === '--disable-mcp-server' && args[i + 1]?.toLowerCase() === 'devchain'),
    ),
  apply: (url, args) => {
    // Additional servers are repeatable. Copilot gives the last definition of an alias precedence.
    const options = beforePrompt(args.argv);
    return {
      ...args,
      argv: [
        ...options,
        '--additional-mcp-config',
        httpConfig(url),
        '--enable-mcp-server',
        'devchain',
        ...args.argv.slice(options.length),
      ],
    };
  },
};

export const opencodeTrackMcp: TrackMcpPolicy = {
  registration: 'launch',
  supportsVersion: isOpencodeV2,
  conflicts: (args) => args.some((arg) => /^--server(?:=|$)/.test(arg)),
  apply: (url, args) => {
    if (!args.argv.includes('--standalone'))
      throw trackMcpUnavailable('Track MCP requires standalone OpenCode 2.');
    return {
      ...args,
      env: mergeOpencodeConfigContent(
        args.env ?? {},
        {
          mcp: {
            devchain: {
              type: 'remote',
              enabled: true,
              url,
              headers: { [TRACK_MCP_SESSION_HEADER]: '{env:DEVCHAIN_SESSION_ID}' },
            },
          },
        },
        'track MCP configuration',
      ),
    };
  },
};

export const devinTrackMcp: TrackMcpPolicy = {
  registration: 'relay',
  conflicts: (args) =>
    args.some(
      (arg, index) =>
        /^--(?:config|cloud)(?:=|$)/.test(arg) ||
        (arg === '--process-model' && args[index + 1] !== 'in-process') ||
        (arg.startsWith('--process-model=') && arg !== '--process-model=in-process'),
    ),
  apply: (_url, args) =>
    beforePrompt(args.argv).some((arg) => /^--process-model(?:=|$)/.test(arg))
      ? args
      : { ...args, argv: ['--process-model', 'in-process', ...args.argv] },
};

export const agyTrackMcp: TrackMcpPolicy = {
  registration: 'relay',
  conflicts: (args) => args.some((arg) => /^--?remote-agent(?:=|$)/.test(arg)),
  apply: (_url, args) => args,
};
