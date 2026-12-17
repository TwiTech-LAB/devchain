import { useEffect } from 'react';
import { useIsMutating, useQuery, type QueryClient } from '@tanstack/react-query';
import { operatorLinkPathSuffix } from '@devchain/shared';
import type { OperatorMcpConfig } from '@/modules/operator-mcp/operator-mcp-access.service';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import {
  fetchOperatorMcpConfig,
  fetchOperatorMcpPublicLink,
  operatorMcpConfigKey,
  operatorMcpPublicLinkKey,
} from '@/ui/lib/operator-mcp';

const refreshMs = 5_000;
const linkKey = (version: OperatorMcpConfig['publicVersion']) => [
  ...operatorMcpPublicLinkKey,
  version,
];

export function hasTokenLink(settings?: OperatorMcpConfig) {
  return Boolean(
    settings &&
      !settings.claimedHost &&
      settings.publicEnabled &&
      settings.tokenAccessEnabled &&
      settings.hasToken &&
      settings.hasPublicLink,
  );
}

export function storeLink(client: QueryClient, config: OperatorMcpConfig, linkId: string | null) {
  void client.cancelQueries({ queryKey: operatorMcpPublicLinkKey });
  if (linkId && config.publicVersion && hasTokenLink(config)) {
    client.setQueryData(linkKey(config.publicVersion), {
      linkId,
      publicVersion: config.publicVersion,
    });
  } else {
    client.removeQueries({ queryKey: operatorMcpPublicLinkKey });
  }
}

export const operatorConfigQuery = {
  queryKey: operatorMcpConfigKey,
  queryFn: async () => {
    try {
      return await fetchOperatorMcpConfig();
    } catch {
      throw new Error('Could not load Operator MCP settings from this PC.');
    }
  },
};

export function useOperatorConnection() {
  const client = useHomeQueryClient();
  const config = useQuery(
    {
      ...operatorConfigQuery,
      refetchOnWindowFocus: 'always',
      refetchOnMount: 'always',
      // The cloud tunnel can renegotiate without changing the UI socket or settings version.
      refetchInterval: ({ state }) => (state.data?.claimedHost ? false : refreshMs),
    },
    client,
  );
  const settings = config.data;
  const rotating = useIsMutating({ mutationKey: operatorMcpPublicLinkKey }, client) > 0;
  const linked = hasTokenLink(settings);
  const link = useQuery(
    {
      queryKey: linkKey(settings?.publicVersion ?? null),
      queryFn: async () => {
        // A rotation can commit between the config and link reads.
        const snapshot = await fetchOperatorMcpPublicLink();
        return snapshot.linkId &&
          snapshot.publicVersion &&
          snapshot.publicVersion === settings?.publicVersion
          ? snapshot
          : null;
      },
      enabled: linked && !rotating,
      refetchInterval: refreshMs,
      staleTime: refreshMs,
      gcTime: 0,
      retry: false,
    },
    client,
  );
  useEffect(() => {
    if (settings && !linked) client.removeQueries({ queryKey: operatorMcpPublicLinkKey });
  }, [client, settings, linked]);

  const linkId = link.data?.linkId;
  const ready =
    linked &&
    !rotating &&
    !config.error &&
    !link.error &&
    settings?.publicStatus === 'active' &&
    settings.publicPublishState === 'accepted';
  const url =
    ready && linkId && settings?.publicUrlBase
      ? `${settings.publicUrlBase.replace(/\/+$/, '')}${operatorLinkPathSuffix(linkId)}`
      : null;
  return { config, url, rotating, linkError: linked && !rotating ? link.error : null };
}
