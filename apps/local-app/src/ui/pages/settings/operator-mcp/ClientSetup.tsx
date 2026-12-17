import { useLayoutEffect, useState } from 'react';
import { Terminal } from 'lucide-react';
import { Button } from '@/ui/components/ui/button';
import { Disclosure, shortPublicUrl } from './ConnectionFields';
import { CopyTextButton } from '@/ui/components/shared/CopyTextButton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/components/ui/tabs';

const serverNames = {
  local: 'devchain-operator',
  remote: 'devchain-operator-remote',
  public: 'devchain-operator-public',
} as const;

interface ClientSetupProps {
  url: string;
  mode: keyof typeof serverNames;
  active?: boolean;
  consumeOpenRequest?: () => void;
}

function Snippet({
  text,
  display = text,
  label,
}: {
  text: string;
  display?: string;
  label: string;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-1 rounded-md bg-muted">
      <pre
        className="whitespace-pre-wrap py-3 pl-3 text-xs [overflow-wrap:anywhere]"
        translate="no"
      >
        <code>{display}</code>
      </pre>
      <CopyTextButton
        text={text}
        label={label}
        className="m-1 p-2 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      />
    </div>
  );
}

function examples(mode: ClientSetupProps['mode'], url: string) {
  const name = serverNames[mode];
  const authenticated = mode !== 'local';
  const mcpJson = (entry: object) => JSON.stringify({ mcpServers: { [name]: entry } }, null, 2);
  const claudeCode = authenticated
    ? mcpJson({
        type: 'http',
        url,
        headers: { Authorization: 'Bearer ${DEVCHAIN_OPERATOR_TOKEN}' },
      })
    : `claude mcp add --transport http ${name} ${url}`;
  const codexFlag = authenticated ? ' --bearer-token-env-var DEVCHAIN_OPERATOR_TOKEN' : '';
  const cursor = mcpJson({
    url,
    ...(authenticated
      ? { headers: { Authorization: 'Bearer ${env:DEVCHAIN_OPERATOR_TOKEN}' } }
      : {}),
  });

  return { url, claudeCode, codex: `codex mcp add ${name} --url ${url}${codexFlag}`, cursor };
}

export function ClientSetup(props: ClientSetupProps) {
  const { mode, url, consumeOpenRequest } = props;
  const [client, setClient] = useState(mode === 'public' ? 'claude-apps' : 'claude-code');
  return (
    <Disclosure
      key={mode === 'public' ? url : mode}
      title="Client setup"
      icon={Terminal}
      consumeOpenRequest={consumeOpenRequest}
    >
      <ClientExamples {...props} client={client} setClient={setClient} />
    </Disclosure>
  );
}

function ClientExamples({
  mode,
  url,
  active = true,
  consumeOpenRequest,
  client,
  setClient,
}: ClientSetupProps & { client: string; setClient: (value: string) => void }) {
  // Opening setup explicitly mounts fresh examples. A hidden panel keeps its selected tab.
  const [masked, setMasked] = useState(false);
  useLayoutEffect(() => {
    if (!active) setMasked(true);
    else if (consumeOpenRequest) setMasked(false);
  }, [active, consumeOpenRequest]);

  const copy = examples(mode, url);
  const display = masked ? examples(mode, shortPublicUrl(url)) : copy;
  return (
    <>
      {masked && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setMasked(false)}>
            Show full URL in examples
          </Button>
          <span className="text-sm text-muted-foreground">Copy includes the full URL.</span>
        </div>
      )}
      {mode === 'remote' && (
        <p className="text-sm text-muted-foreground">
          Use your proxy hostname and set <code>DEVCHAIN_OPERATOR_TOKEN</code> in the client’s
          environment.
        </p>
      )}
      {mode === 'public' && client !== 'claude-apps' && (
        <p className="text-sm text-muted-foreground">
          Set <code>DEVCHAIN_OPERATOR_TOKEN</code> in the environment for Claude Code, Codex, and
          Cursor.
        </p>
      )}
      <Tabs value={client} onValueChange={setClient}>
        <TabsList aria-label="MCP client" className="h-auto max-w-full flex-wrap justify-start">
          {mode === 'public' && <TabsTrigger value="claude-apps">Claude apps</TabsTrigger>}
          <TabsTrigger value="claude-code">Claude Code</TabsTrigger>
          <TabsTrigger value="codex">Codex</TabsTrigger>
          <TabsTrigger value="cursor">Cursor</TabsTrigger>
        </TabsList>
        {mode === 'public' && (
          <TabsContent value="claude-apps" className="space-y-2">
            <p className="text-sm text-muted-foreground">
              Add a custom connector with this URL and request header. Replace{' '}
              <code>{'<token>'}</code> with your saved Operator MCP token.
            </p>
            <Snippet text={copy.url} display={display.url} label="Copy Claude apps URL" />
            <Snippet text="authorization: Bearer <token>" label="Copy Claude apps header" />
          </TabsContent>
        )}
        <TabsContent value="claude-code" className="space-y-2">
          {mode !== 'local' && (
            <p className="text-sm text-muted-foreground">
              Add the entry to <code>.mcp.json</code> in your project.
            </p>
          )}
          <Snippet
            text={copy.claudeCode}
            display={display.claudeCode}
            label="Copy Claude Code snippet"
          />
        </TabsContent>
        <TabsContent value="codex">
          <Snippet text={copy.codex} display={display.codex} label="Copy Codex snippet" />
        </TabsContent>
        <TabsContent value="cursor" className="space-y-2">
          <p className="text-sm text-muted-foreground">
            Add the entry to <code>~/.cursor/mcp.json</code>.
          </p>
          <Snippet text={copy.cursor} display={display.cursor} label="Copy Cursor snippet" />
        </TabsContent>
      </Tabs>
    </>
  );
}
