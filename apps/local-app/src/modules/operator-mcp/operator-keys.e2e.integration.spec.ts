import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { OperatorPermission } from '@devchain/shared';
import { ProjectChangeJournal } from '../project-changes/project-change-journal';
import { recordMessagesHeld } from '../sessions/services/message-failure-change';
import { SettingsService } from '../settings/services/settings.service';
import type { GuardedKeyResult } from '../terminal/services/terminal-io/guarded-key';
import { TerminalIOService } from '../terminal/services/terminal-io/terminal-io.service';
import { TerminalSessionRegistry } from '../terminal/services/terminal-session/terminal-session-registry';
import {
  changesArgs,
  mcpHeaders,
  oauthFrame,
  readAnswer,
  readScopedAnswer,
  startWaitInstances,
  toolCall,
  type OwnedProject,
  type WaitAnswer,
  type WaitInstances,
} from './project-changes-wait.fixture';
import { OperatorMcpAccessService } from './operator-mcp-access.service';

const TOKEN = `dco_${randomBytes(32).toString('base64url')}`;
const LINK_ID = `dcl_${randomBytes(32).toString('base64url')}`;
type Tool = 'read' | 'write' | 'destroy';

// Real routes, proxy and tunnel: each can change or hide the answer of a key on the way. The
// terminal is replaced, because its outcomes have their own tests with a real tmux.
describe('Operator keys over every route', () => {
  let fixture: WaitInstances;

  beforeAll(async () => {
    fixture = await startWaitInstances();
    const { app } = fixture.home;
    // The instances share one claim record. A real home is not claimed, and only an unclaimed
    // instance admits tokens.
    jest.spyOn(app.get(OperatorMcpAccessService), 'isClaimed').mockReturnValue(false);
    await app.get(SettingsService).updateOperatorMcpSettings((current) => ({
      ...current,
      localEnabled: true,
      remoteEnabled: true,
      publicEnabled: true,
      tokenAccessEnabled: true,
      publicLinkId: LINK_ID,
      tokenSha256: createHash('sha256').update(TOKEN).digest('hex'),
    }));
  }, 120_000);

  afterAll(async () => {
    await fixture?.instances.close();
  });

  const call = async (path: string, tool: Tool, args: object, bearer?: string) => {
    const response = await fetch(fixture.home.url + path, {
      method: 'POST',
      headers: { ...mcpHeaders, ...(bearer && { authorization: `Bearer ${bearer}` }) },
      body: JSON.stringify(toolCall(tool as 'read', args)),
    });
    const text = await response.text();
    if (!text) throw new Error(`empty ${response.status}`);
    return readAnswer(text);
  };

  const oauth = async (
    tool: Tool,
    args: object,
    permission: OperatorPermission = 'operator.control',
    workspaceId = fixture.homeWorkspaceId,
  ): Promise<WaitAnswer> => {
    const { home } = fixture;
    const { frame, receive } = oauthFrame(
      { home, homeWorkspaceId: workspaceId },
      tool as 'read',
      args,
    );
    frame.context.permission = permission;
    return readScopedAnswer(await receive(frame));
  };

  const callers = [
    ['a local caller', (tool: Tool, args: object) => call('/operator/mcp', tool, args)],
    [
      'a token caller',
      (tool: Tool, args: object) => call('/operator-remote/mcp', tool, args, TOKEN),
    ],
    ['a read-write OAuth caller', (tool: Tool, args: object) => oauth(tool, args)],
  ] as const;

  const owners = [
    ['Home', () => fixture.atHome],
    ['a VM', () => fixture.onVm],
  ] as const;

  /** A running terminal of the seeded session, with a replaced screen and guarded send. */
  function terminalOf({ owner, projectId }: OwnedProject) {
    const { id: sessionId } = owner.sqlite
      .prepare(
        `SELECT s.id FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE a.project_id = ?`,
      )
      .get(projectId) as { id: string };
    const registry = owner.app.get(TerminalSessionRegistry);
    if (!registry.get(sessionId)) registry.create(sessionId, `keys-${sessionId}`);
    const send = jest.fn<Promise<GuardedKeyResult>, []>();
    Object.assign(owner.app.get(TerminalIOService), {
      readTokenScreen: jest.fn().mockResolvedValue({ screenToken: 'token', text: 'Menu\n' }),
      sendGuardedKey: send,
    });
    const target = { params: { id: sessionId } };
    const args = (operation: string, body: object) => ({
      operation,
      ...target,
      body: { projectId, ...body },
    });
    return {
      send,
      args,
      screen: { operation: 'sessions.get-screen', ...target, query: { projectId } },
    };
  }

  const outcomes: GuardedKeyResult[] = [
    { outcome: 'written', screenAtSend: 'same', screenChanged: false },
    { outcome: 'refused', reason: 'screen_changed', message: 'The screen changed.' },
    { outcome: 'unconfirmed' },
  ];

  describe.each(owners)('a session on %s', (_owner, project) => {
    it.each(callers)('gives %s the screen token and every outcome', async (_name, invoke) => {
      const { send, args, screen } = terminalOf(project());

      await expect(invoke('read', screen)).resolves.toMatchObject({
        isError: false,
        data: { screenToken: 'token', text: 'Menu\n' },
      });
      const key = args('sessions.send-key', { key: 'Up', screenToken: 'token' });
      for (const outcome of outcomes) {
        send.mockResolvedValueOnce(outcome);
        await expect(invoke('write', key)).resolves.toEqual({ isError: false, data: outcome });
      }
      await expect(
        invoke('write', args('sessions.send-key', { key: 'Home' })),
      ).resolves.toMatchObject({ data: { reason: 'screen_token_required' } });
      expect(send).toHaveBeenCalledTimes(outcomes.length);
    });

    it.each(callers)('runs a control key of %s only as destructive', async (_name, invoke) => {
      const { send, args } = terminalOf(project());
      send.mockResolvedValue({ outcome: 'unconfirmed' });
      const control = args('sessions.send-control-key', { key: 'ctrl+c', screenToken: 'token' });

      for (const tool of ['read', 'write'] as const) {
        await expect(invoke(tool, control)).resolves.toMatchObject({ isError: true });
      }
      expect(send).not.toHaveBeenCalled();
      await expect(invoke('destroy', control)).resolves.toEqual({
        isError: false,
        data: { outcome: 'unconfirmed' },
      });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('lets a read-only OAuth caller read the screen and send no key', async () => {
      const { send, args, screen } = terminalOf(project());

      await expect(oauth('read', screen, 'operator.read')).resolves.toMatchObject({
        isError: false,
        data: { screenToken: 'token' },
      });
      const keys = [
        ['write', args('sessions.send-key', { key: 'Up', screenToken: 'token' })],
        ['write', args('sessions.send-key', { key: 'Up' })],
        ['destroy', args('sessions.send-control-key', { key: 'ctrl+d', screenToken: 'token' })],
      ] as const;
      for (const [tool, key] of keys) {
        // The bridge admission refuses a write of a read-only grant before the operator runs.
        await expect(oauth(tool, key, 'operator.read')).rejects.toThrow('forbidden');
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('reports held messages to a reader of the project and to no other', async () => {
      const { owner, projectId } = project();
      const read = () => oauth('read', changesArgs(project()), 'operator.read');
      const { cursor } = (await read()).data as { cursor: string };
      const agent = { id: randomUUID(), projectId, trackId: null };
      recordMessagesHeld(owner.app.get(ProjectChangeJournal), agent, 2, 'operator_input');
      const after = changesArgs(project(), { after: cursor });

      await expect(oauth('read', after, 'operator.read')).resolves.toMatchObject({
        isError: false,
        data: {
          groups: [{ kind: 'message', ref: agent.id, steps: [{ code: 'held', waiting: 2 }] }],
        },
      });
      const other = await oauth('read', after, 'operator.read', randomUUID());
      expect(other.isError).toBe(true);
      expect(JSON.stringify(other.data)).not.toContain(agent.id);
    });
  });
});
