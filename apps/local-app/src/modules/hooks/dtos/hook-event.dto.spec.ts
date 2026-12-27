import { HookEventSchema } from './hook-event.dto';

const PROJECT_ID = '11111111-1111-1111-1111-111111111111';
const AGENT_ID = '22222222-2222-2222-2222-222222222222';
const SESSION_ID = '33333333-3333-3333-3333-333333333333';

const sessionStart = {
  hookEventName: 'SessionStart',
  claudeSessionId: 'claude-session-1',
  source: 'startup',
  tmuxSessionName: 'devchain-test',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
};

const preToolUse = {
  hookEventName: 'PreToolUse',
  claudeSessionId: 'claude-session-1',
  toolName: 'AskUserQuestion',
  toolUseId: 'toolu_abc',
  toolInput: {
    questions: [
      {
        question: 'Which color?',
        header: 'Color',
        multiSelect: false,
        options: [{ label: 'Red', description: 'r' }],
      },
    ],
  },
  tmuxSessionName: 'devchain-test',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
};

const postToolUse = {
  hookEventName: 'PostToolUse',
  claudeSessionId: 'claude-session-1',
  toolName: 'AskUserQuestion',
  toolUseId: 'toolu_abc',
  toolInput: { questions: [] },
  toolResponse: 'Color → Red',
  tmuxSessionName: 'devchain-test',
  projectId: PROJECT_ID,
  agentId: AGENT_ID,
  sessionId: SESSION_ID,
};

describe('HookEventSchema (discriminated union)', () => {
  describe('SessionStart (backward compatible)', () => {
    it('accepts a minimal SessionStart payload', () => {
      expect(HookEventSchema.safeParse(sessionStart).success).toBe(true);
    });
  });

  describe('PermissionRequest', () => {
    const { toolInput, toolUseId: _toolUseId, ...common } = preToolUse;
    const permissionRequest = { ...common, hookEventName: 'PermissionRequest', toolName: 'Bash' };

    it.each([{ toolInput }, { toolResponse: 'text' }, { command: 'rm' }])(
      'refuses a detail of the tool call: %j',
      (detail) => {
        expect(HookEventSchema.safeParse(permissionRequest).success).toBe(true);
        expect(HookEventSchema.safeParse({ ...permissionRequest, ...detail }).success).toBe(false);
      },
    );
  });

  describe('turn hooks (UserPromptSubmit, Stop)', () => {
    const userPromptSubmit = {
      hookEventName: 'UserPromptSubmit',
      claudeSessionId: 'claude-session-1',
      firedAtMs: 1_700_000_000_000,
      transcriptPath: '/tmp/t.jsonl',
      tmuxSessionName: 'devchain-test',
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
    };

    it('accepts a UserPromptSubmit with and without a hook time', () => {
      expect(HookEventSchema.safeParse(userPromptSubmit).success).toBe(true);
      const { firedAtMs, ...withoutTime } = userPromptSubmit;
      void firedAtMs;
      expect(HookEventSchema.safeParse(withoutTime).success).toBe(true);
    });

    it('accepts a Stop with a hook time', () => {
      expect(
        HookEventSchema.safeParse({ ...userPromptSubmit, hookEventName: 'Stop' }).success,
      ).toBe(true);
    });
  });

  describe('PreToolUse', () => {
    it('accepts a PreToolUse payload and preserves the questions object', () => {
      const result = HookEventSchema.safeParse(preToolUse);
      expect(result.success).toBe(true);
      if (result.success && result.data.hookEventName === 'PreToolUse') {
        expect(result.data.toolInput).toEqual(preToolUse.toolInput);
        expect(result.data.toolUseId).toBe('toolu_abc');
      }
    });
  });

  describe('PostToolUse', () => {
    it('accepts a PostToolUse payload with a string toolResponse', () => {
      expect(HookEventSchema.safeParse(postToolUse).success).toBe(true);
    });
  });

  describe('Stop (agentStop) variant', () => {
    const stop = {
      hookEventName: 'Stop',
      stopReason: 'end_turn',
      transcriptPath: '/home/u/.copilot/session-state/abc/events.jsonl',
      providerName: 'copilot',
      providerSessionId: 'copilot-session-1',
      tmuxSessionName: 'devchain-test',
      projectId: PROJECT_ID,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
    };

    it('accepts a Copilot Stop payload (providerSessionId, no claudeSessionId)', () => {
      const result = HookEventSchema.safeParse(stop);
      expect(result.success).toBe(true);
      if (result.success && result.data.hookEventName === 'Stop') {
        expect(result.data.stopReason).toBe('end_turn');
        expect(result.data.transcriptPath).toBe(stop.transcriptPath);
        expect(result.data.providerSessionId).toBe('copilot-session-1');
      }
    });

    it('rejects unknown keys on Stop (strict mode)', () => {
      expect(HookEventSchema.safeParse({ ...stop, rogueKey: 'x' }).success).toBe(false);
    });
  });

  describe('StatusLine', () => {
    const statusLine = {
      hookEventName: 'StatusLine',
      sessionId: SESSION_ID,
      epoch: 'process-epoch-1',
      sequence: 0,
      claudeSessionId: 'claude-runtime-session-1',
      modelId: 'claude-sonnet-4-6',
      contextWindowTokens: 1_000_000,
    };

    it('accepts only the minimal bounded runtime-context payload', () => {
      const result = HookEventSchema.safeParse(statusLine);
      expect(result.success).toBe(true);
      if (result.success && result.data.hookEventName === 'StatusLine') {
        expect(result.data).toEqual(statusLine);
      }
    });

    it('rejects unknown injected, authentication, and capability fields', () => {
      expect(HookEventSchema.safeParse({ ...statusLine, projectId: PROJECT_ID }).success).toBe(
        false,
      );
      expect(
        HookEventSchema.safeParse({ ...statusLine, authorization: 'Bearer value' }).success,
      ).toBe(false);
      expect(HookEventSchema.safeParse({ ...statusLine, capabilitySecret: 'secret' }).success).toBe(
        false,
      );
    });

    it('rejects malformed epochs and unsafe sequences', () => {
      expect(HookEventSchema.safeParse({ ...statusLine, epoch: 'contains spaces' }).success).toBe(
        false,
      );
      expect(HookEventSchema.safeParse({ ...statusLine, sequence: -1 }).success).toBe(false);
      expect(
        HookEventSchema.safeParse({ ...statusLine, sequence: Number.MAX_SAFE_INTEGER + 1 }).success,
      ).toBe(false);
    });
  });

  describe('provider-aware SessionStart (Copilot)', () => {
    it('accepts a Copilot SessionStart with providerName/providerSessionId and no claudeSessionId', () => {
      const copilotSessionStart = {
        hookEventName: 'SessionStart',
        source: 'new',
        providerName: 'copilot',
        providerSessionId: 'copilot-session-1',
        tmuxSessionName: 'devchain-test',
        projectId: PROJECT_ID,
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
      };
      const result = HookEventSchema.safeParse(copilotSessionStart);
      expect(result.success).toBe(true);
      if (result.success && result.data.hookEventName === 'SessionStart') {
        expect(result.data.providerName).toBe('copilot');
        expect(result.data.claudeSessionId).toBeUndefined();
      }
    });
  });

  describe('rejection (malformed / strict)', () => {
    it('rejects unknown keys (strict mode) on any variant', () => {
      expect(HookEventSchema.safeParse({ ...sessionStart, rogueKey: 'x' }).success).toBe(false);
      expect(HookEventSchema.safeParse({ ...preToolUse, rogueKey: 'x' }).success).toBe(false);
    });
  });
});
