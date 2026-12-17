import { useEffect, useRef, useState } from 'react';
import { matchQuery, useIsMutating, useMutation } from '@tanstack/react-query';
import type {
  OperatorEnablePublicRequest,
  OperatorMcpConfig,
  OperatorMcpConfigPatch,
  OperatorPermissionsRequest,
} from '@/modules/operator-mcp/operator-mcp-access.service';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { SessionApiError } from '@/ui/lib/http-json';
import {
  enableOperatorMcpPublic,
  operatorMcpConfigKey,
  operatorMcpPublicLinkKey,
  removeOperatorMcpToken,
  replaceOperatorMcpPublicLink,
  replaceOperatorMcpToken,
  updateOperatorMcpConfig,
  updateOperatorPermissions,
} from '@/ui/lib/operator-mcp';
import { hasTokenLink, operatorConfigQuery, storeLink } from './useOperatorConnection';

export interface NewToken {
  token: string;
  source: 'public' | 'proxy';
  tokenCreatedAt: string | null;
}

const mutationKey = ['operator-mcp', 'settings'] as const;
const configFilter = { queryKey: operatorMcpConfigKey, exact: true };
const changed = 'Settings changed. Review and try again.';
const lost =
  'Could not confirm the update. Check your home settings before retrying. If a token was created and you lost it, choose Replace token in Advanced settings.';

class TokenRequiredError extends Error {}

function credentialError(error: unknown, fallback = lost) {
  if (error instanceof SessionApiError && error.status === 409) {
    return new Error(
      error.payload?.code === 'OPERATOR_TOKEN_EXISTS'
        ? 'An Operator MCP token already exists. Replace it to create a new one.'
        : changed,
    );
  }
  return new Error(fallback);
}

export function useOperatorActions(onTokenCreated: (created: NewToken) => void) {
  const client = useHomeQueryClient();
  const [error, setError] = useState<string | null>(null);
  const latestAction = useRef(0);
  const [needsRead, setNeedsRead] = useState(false);
  const pending = useIsMutating({ mutationKey }, client) > 0;

  useEffect(() => {
    const cache = client.getQueryCache();
    return cache.subscribe((event) => {
      // Only a completed home read can unblock credentials. A local cache patch cannot.
      if (
        event.type === 'updated' &&
        event.action.type === 'success' &&
        !event.action.manual &&
        matchQuery(configFilter, event.query)
      ) {
        setNeedsRead(false);
      }
    });
  }, [client]);

  const begin = () => {
    setError(null);
    return ++latestAction.current;
  };
  const refresh = () => client.invalidateQueries({ ...configFilter, refetchType: 'all' });
  const applyConfig = (next: OperatorMcpConfig) => {
    void client.cancelQueries(configFilter);
    if (!hasTokenLink(next)) storeLink(client, next, null);
    client.setQueryData(operatorMcpConfigKey, next);
  };
  const reportError = (reason: Error, action: number | undefined) => {
    if (action !== latestAction.current) return false;
    setError(reason.message);
    return true;
  };
  const recover = (reason: Error, action: number | undefined) => {
    if (!reportError(reason, action)) return;
    setNeedsRead(true);
    // Discard any read that started before the outcome, even if the card has unmounted.
    void client.cancelQueries(configFilter);
    return client.prefetchQuery({ ...operatorConfigQuery, staleTime: 0, retry: false });
  };
  const update = useMutation(
    {
      mutationKey,
      retry: false,
      onMutate: begin,
      mutationFn: async (change: OperatorMcpConfigPatch) => {
        try {
          return await updateOperatorMcpConfig(change);
        } catch (reason) {
          if (
            reason instanceof SessionApiError &&
            reason.status === 409 &&
            reason.payload?.code === 'OPERATOR_TOKEN_REQUIRED'
          ) {
            throw new TokenRequiredError(
              'Create an access token in Advanced settings before enabling the proxy.',
            );
          }
          throw new Error(
            reason instanceof SessionApiError &&
            reason.payload?.code === 'OPERATOR_INVALID_ALLOWLIST_ENTRY'
              ? 'Enter a valid IP address or CIDR range.'
              : 'Could not update Operator MCP settings.',
          );
        }
      },
      onSuccess: applyConfig,
      onError: (reason, _, action) => {
        if (reason instanceof TokenRequiredError) return recover(reason, action);
        reportError(reason, action);
      },
    },
    client,
  );
  const remove = useMutation(
    {
      mutationKey,
      retry: false,
      onMutate: begin,
      mutationFn: async () => {
        try {
          return await removeOperatorMcpToken();
        } catch (reason) {
          throw credentialError(
            reason,
            'Could not confirm token removal. Check your home settings before retrying.',
          );
        }
      },
      onSuccess: applyConfig,
      onError: (reason, _, action) => recover(reason, action),
    },
    client,
  );
  const enable = useMutation(
    {
      mutationKey,
      retry: false,
      onMutate: begin,
      mutationFn: async (request: OperatorEnablePublicRequest) => {
        // The card may already be unmounted. Only the System dialog receives cleartext.
        try {
          const { config, token, linkId } = await enableOperatorMcpPublic(request);
          if (request.method === 'link' && token)
            onTokenCreated({ token, source: 'public', tokenCreatedAt: config.tokenCreatedAt });
          if (request.method === 'link' && linkId) storeLink(client, config, linkId);
          return config;
        } catch (reason) {
          throw credentialError(
            reason,
            request.method === 'link'
              ? lost
              : 'Could not confirm Public access. Check your home settings before retrying.',
          );
        }
      },
      onSuccess: applyConfig,
      onError: (reason, _, action) => recover(reason, action),
    },
    client,
  );
  const permissions = useMutation(
    {
      mutationKey,
      retry: false,
      onMutate: begin,
      mutationFn: async (request: OperatorPermissionsRequest) => {
        try {
          return await updateOperatorPermissions(request);
        } catch (reason) {
          throw credentialError(
            reason,
            'Could not confirm OAuth app access. Check Home settings before retrying.',
          );
        }
      },
      onSuccess: async (next) => {
        applyConfig(next);
        await refresh();
      },
      onError: (reason, _, action) => recover(reason, action),
    },
    client,
  );
  const create = useMutation(
    {
      mutationKey,
      retry: false,
      onMutate: begin,
      mutationFn: async ({
        createOnly,
        source,
      }: {
        createOnly: boolean;
        source: NewToken['source'];
      }) => {
        try {
          const { token, tokenCreatedAt } = await replaceOperatorMcpToken({ createOnly });
          onTokenCreated({ token, tokenCreatedAt, source });
          return tokenCreatedAt;
        } catch (reason) {
          throw credentialError(reason);
        }
      },
      onSuccess: (tokenCreatedAt) => {
        void client.cancelQueries(configFilter);
        client.setQueryData<OperatorMcpConfig>(
          operatorMcpConfigKey,
          (previous) =>
            previous && {
              ...previous,
              hasToken: true,
              tokenCreatedAt,
              ...(hasTokenLink(previous) && { publicPublishState: 'pending' as const }),
            },
        );
        void refresh();
      },
      onError: (reason, _, action) => recover(reason, action),
    },
    client,
  );
  const rotate = useMutation(
    {
      mutationKey: operatorMcpPublicLinkKey,
      retry: false,
      onMutate: () => {
        client.removeQueries({ queryKey: operatorMcpPublicLinkKey });
        return begin();
      },
      mutationFn: async () => {
        // The rotation response has no revision. Read the current link again after refreshing.
        try {
          await replaceOperatorMcpPublicLink();
        } catch {
          throw new Error(
            'Could not confirm the new public link. Check the current URL before retrying.',
          );
        }
      },
      onError: (reason, _, action) => reportError(reason, action),
      onSettled: refresh,
    },
    client,
  );

  return {
    error,
    needsRead,
    busy: update.isPending || (pending && !needsRead),
    patch(change: OperatorMcpConfigPatch, onSuccess?: () => void) {
      update.mutate(change, { onSuccess });
    },
    permissions(settings: OperatorMcpConfig, enabled: boolean, controlEnabled: boolean) {
      if (
        !settings.publicVersion ||
        !settings.publicPermissionsRevision ||
        !settings.publicPermissionsSupported
      )
        return;
      permissions.mutate({
        enabled,
        controlEnabled,
        expectedPublicVersion: settings.publicVersion,
        expectedPermissionsRevision: settings.publicPermissionsRevision,
        expectedStoppedAt: settings.publicStoppedAt,
        expectedPermissionsSupported: settings.publicPermissionsSupported,
      });
    },
    enable(
      settings: OperatorMcpConfig,
      method: OperatorEnablePublicRequest['method'],
      reread = false,
    ) {
      if (settings.publicProgressSupported == null) return;
      enable.mutate(
        {
          method,
          expectedPublicVersion: settings.publicVersion,
          expectedStoppedAt: settings.publicStoppedAt,
          expectedProgressSupported: settings.publicProgressSupported,
        },
        reread ? { onSuccess: () => void refresh() } : undefined,
      );
    },
    rotate() {
      rotate.mutate();
    },
    token: {
      create(createOnly: boolean, source: NewToken['source']) {
        create.mutate({ createOnly, source });
      },
      remove() {
        remove.mutate();
      },
    },
  };
}

export type OperatorActions = ReturnType<typeof useOperatorActions>;
