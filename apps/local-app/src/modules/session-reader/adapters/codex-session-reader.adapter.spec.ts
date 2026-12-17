import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CodexSessionReaderAdapter,
  extractCodexMetadataFromContent,
} from './codex-session-reader.adapter';
import type { PricingServiceInterface } from '../services/pricing.interface';
import { parseCodexJsonl } from '../parsers/codex-jsonl.parser';
import { readTurnSteps } from './utils/turn-steps';

const mockPricing: PricingServiceInterface = {
  calculateMessageCost: jest.fn().mockReturnValue(0),
  getCatalogContextWindowSize: jest.fn().mockReturnValue(200_000),
  getContextWindowSize: jest.fn().mockReturnValue(200_000),
};

const SESSION_ID = '019e17bb-1111-7222-8333-abcdefabcdef';
const FILENAME_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function createAdapter(): CodexSessionReaderAdapter {
  return new CodexSessionReaderAdapter(mockPricing);
}

function sessionMetaLine(id = SESSION_ID): string {
  return JSON.stringify({
    timestamp: '2026-05-11T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id,
      timestamp: '2026-05-11T10:00:00.000Z',
      cwd: '/tmp/project',
    },
  });
}

function writeFile(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function withTempHome(prefix: string): {
  tempHome: string;
  cleanup: () => void;
} {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    tempHome,
    cleanup: () => fs.rmSync(tempHome, { recursive: true, force: true }),
  };
}

function setAdapterHome(adapter: CodexSessionReaderAdapter, homeDir: string): void {
  (adapter as unknown as { homeDir: string }).homeDir = homeDir;
}

describe('CodexSessionReaderAdapter provider session id extraction', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('opts in to reporting its own context window', () => {
    expect(createAdapter().reportsContextWindow).toBe(true);
  });

  describe('extractCandidateMetadata', () => {
    it('returns providerSessionId, timestamp, and workspacePath from a valid first-line session_meta event', () => {
      const adapter = createAdapter();

      expect(
        adapter.extractCandidateMetadata(
          `${sessionMetaLine()}\n${JSON.stringify({ type: 'turn_context', payload: {} })}\n`,
        ),
      ).toEqual({
        providerSessionId: SESSION_ID,
        timestamp: '2026-05-11T10:00:00.000Z',
        workspacePath: '/tmp/project',
      });
    });

    it.each([
      ['malformed JSON', '{not-json}\n'],
      [
        'not session_meta',
        JSON.stringify({ type: 'turn_context', payload: { id: SESSION_ID } }) + '\n',
      ],
      ['unterminated line', sessionMetaLine()],
    ])('returns no metadata for %s', (_name, head) => {
      expect(createAdapter().extractCandidateMetadata(head)).toBeUndefined();
    });
  });

  describe('extractCodexMetadataFromContent', () => {
    it('returns provider id, timestamp, and cwd from a valid first-line session_meta event', () => {
      expect(
        extractCodexMetadataFromContent(
          `${sessionMetaLine()}\n${JSON.stringify({ type: 'turn_context', payload: {} })}\n`,
        ),
      ).toEqual({
        providerSessionId: SESSION_ID,
        metaTimestamp: '2026-05-11T10:00:00.000Z',
        metaCwd: '/tmp/project',
      });
    });

    it('returns null metadata fields for partial or malformed content', () => {
      expect(extractCodexMetadataFromContent(sessionMetaLine())).toEqual({
        providerSessionId: null,
        metaTimestamp: null,
        metaCwd: null,
      });
      expect(extractCodexMetadataFromContent('{bad json}\n')).toEqual({
        providerSessionId: null,
        metaTimestamp: null,
        metaCwd: null,
      });
    });
  });

  describe('extractProviderSessionIdFromFile', () => {
    it('returns null for a partially flushed file with no newline within the read cap', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-partial-');
      const filePath = writeFile(path.join(tempHome, 'rollout.jsonl'), sessionMetaLine());

      try {
        await expect(adapter.extractProviderSessionIdFromFile(filePath)).resolves.toBeNull();
      } finally {
        cleanup();
      }
    });

    it('returns null for a missing file', async () => {
      const adapter = createAdapter();

      await expect(
        adapter.extractProviderSessionIdFromFile('/missing/codex-rollout.jsonl'),
      ).resolves.toBeNull();
    });
  });

  describe('discoverSessionFile', () => {
    it('sets providerSessionId from content on the transcriptPath statFile branch', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-stat-');
      const filePath = writeFile(path.join(tempHome, 'plain-name.jsonl'), `${sessionMetaLine()}\n`);

      try {
        const results = await adapter.discoverSessionFile({
          projectRoot: '/tmp/project',
          transcriptPath: filePath,
        });

        expect(results).toHaveLength(1);
        expect(results[0].providerSessionId).toBe(SESSION_ID);
      } finally {
        cleanup();
      }
    });

    it('falls back to filename UUID on transcriptPath when session_meta is missing', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-filename-');
      const filePath = writeFile(
        path.join(tempHome, `rollout-2026-05-11T10-00-00-${FILENAME_ID}.jsonl`),
        `${JSON.stringify({ type: 'turn_context', payload: {} })}\n`,
      );

      try {
        const results = await adapter.discoverSessionFile({
          projectRoot: '/tmp/project',
          transcriptPath: filePath,
        });

        expect(results).toHaveLength(1);
        expect(results[0].providerSessionId).toBe(FILENAME_ID);
      } finally {
        cleanup();
      }
    });

    it('leaves providerSessionId undefined when transcriptPath has neither metadata nor filename UUID', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-none-');
      const filePath = writeFile(path.join(tempHome, 'plain-name.jsonl'), '{bad json}\n');

      try {
        const results = await adapter.discoverSessionFile({
          projectRoot: '/tmp/project',
          transcriptPath: filePath,
        });

        expect(results).toHaveLength(1);
        expect(results[0].providerSessionId).toBeUndefined();
      } finally {
        cleanup();
      }
    });

    it('skips Syncthing marker directories during the date-directory scan', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-syncthing-markers-');
      setAdapterHome(adapter, tempHome);
      const sessions = path.join(tempHome, '.codex/sessions');
      const name = `rollout-2026-05-11T10-00-00-${FILENAME_ID}.jsonl`;
      writeFile(path.join(sessions, '2026/05/11', name), `${sessionMetaLine()}\n`);
      writeFile(path.join(sessions, '.stversions/2026/05', name), `${sessionMetaLine()}\n`);
      fs.mkdirSync(path.join(sessions, '.stfolder'));
      writeFile(path.join(sessions, '.stignore'), '(?d).DS_Store\n');

      try {
        const results = await adapter.discoverSessionFile({ projectRoot: '/tmp/project' });

        expect(results.map((r) => r.filePath)).toEqual([path.join(sessions, '2026/05/11', name)]);
      } finally {
        cleanup();
      }
    });

    it('uses filename UUID during date-directory scan without reading file content', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-scan-filename-');
      setAdapterHome(adapter, tempHome);
      writeFile(
        path.join(
          tempHome,
          '.codex/sessions/2026/05/11',
          `rollout-2026-05-11T10-00-00-${FILENAME_ID}.jsonl`,
        ),
        `${JSON.stringify({ type: 'turn_context', payload: {} })}\n`,
      );
      const contentSpy = jest.spyOn(adapter, 'extractProviderSessionIdFromFile');

      try {
        const results = await adapter.discoverSessionFile({ projectRoot: '/tmp/project' });

        expect(results).toHaveLength(1);
        expect(results[0].providerSessionId).toBe(FILENAME_ID);
        expect(contentSpy).not.toHaveBeenCalled();
      } finally {
        contentSpy.mockRestore();
        cleanup();
      }
    });

    it('uses session_meta content during date-directory scan when filename has no UUID', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-scan-content-');
      setAdapterHome(adapter, tempHome);
      writeFile(
        path.join(tempHome, '.codex/sessions/2026/05/11', 'rollout-without-uuid.jsonl'),
        `${sessionMetaLine()}\n`,
      );

      try {
        const results = await adapter.discoverSessionFile({ projectRoot: '/tmp/project' });

        expect(results).toHaveLength(1);
        expect(results[0].providerSessionId).toBe(SESSION_ID);
      } finally {
        cleanup();
      }
    });
  });

  describe('parseFullSession', () => {
    it('uses parser session_meta id before filename extraction for non-rollout filenames', async () => {
      const adapter = createAdapter();
      const { tempHome, cleanup } = withTempHome('codex-provider-id-parse-');
      const filePath = writeFile(path.join(tempHome, 'plain-name.jsonl'), `${sessionMetaLine()}\n`);

      try {
        await expect(adapter.parseFullSession(filePath)).resolves.toMatchObject({
          id: SESSION_ID,
          providerName: 'codex',
        });
      } finally {
        cleanup();
      }
    });
  });
});

// The adapter boundary exercises real rollout folding and the summary seed it exposes.
describe('Codex recent turn steps', () => {
  function responseItem(payload: Record<string, unknown>): string {
    return JSON.stringify({
      timestamp: '2026-05-11T10:00:01.000Z',
      type: 'response_item',
      payload,
    });
  }

  function prompt(text: string): string {
    return responseItem({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  }

  it.each([
    { ending: 'a folded tool call', endsWithPrompt: false },
    { ending: 'a new user prompt', endsWithPrompt: true },
  ])('seeds steps when the rollout ends with $ending', async ({ endsWithPrompt }) => {
    const adapter = createAdapter();
    const { tempHome, cleanup } = withTempHome('codex-steps-');
    try {
      const entries = [
        sessionMetaLine(),
        prompt('First prompt'),
        responseItem({ type: 'function_call', call_id: 'old', name: 'read_file' }),
        prompt('Current prompt'),
        responseItem({ type: 'function_call', call_id: 'oldest', name: 'list_files' }),
        responseItem({ type: 'function_call', call_id: 'search', name: 'search' }),
        responseItem({ type: 'function_call', call_id: 'read', name: 'read_file' }),
        responseItem({
          type: 'function_call',
          call_id: 'read',
          name: 'read_file',
          arguments: JSON.stringify({ path: '/private/context.ts' }),
        }),
        responseItem({ type: 'function_call_output', call_id: 'read', output: 'file contents' }),
        responseItem({
          type: 'local_shell_call',
          call_id: 'shell',
          action: { command: ['pnpm', 'test'] },
        }),
      ];
      if (endsWithPrompt) entries.push(prompt('Next prompt'));
      const filePath = writeFile(path.join(tempHome, 'rollout.jsonl'), entries.join('\n') + '\n');
      const full = await adapter.parseFullSession(filePath);
      const summary = await adapter.getSummary({ filePath, providerName: 'codex', kind: 'file' });

      expect(full.messages[3].toolCalls.map((call) => call.id)).toEqual([
        'oldest',
        'search',
        'read',
        'read',
        'shell',
      ]);
      expect(summary.laneSeed.recentSteps).toEqual(
        endsWithPrompt
          ? []
          : [
              { toolCallId: 'shell', label: 'shell' },
              { toolCallId: 'read', label: 'read_file: context.ts' },
              { toolCallId: 'search', label: 'search' },
            ],
      );
      expect(summary.laneSeed.recentSteps).toEqual(readTurnSteps(full.messages, 'codex'));
    } finally {
      cleanup();
    }
  });

  it.each([
    { name: 'Bash', args: { description: 'Private note' } },
    { name: 'Task', args: { description: 'Private note' } },
    { name: 'read_file', args: { path: '/work/private-fixture.txt' } },
  ])('keeps MCP arguments out of every read mode for $name', async ({ name, args }) => {
    const adapter = createAdapter();
    const { tempHome, cleanup } = withTempHome('codex-mcp-steps-');
    try {
      const prefix = `${sessionMetaLine()}\n${prompt('Find review notes')}\n`;
      const records = [
        responseItem({
          type: 'function_call',
          call_id: 'lookup',
          namespace: 'mcp__review',
          name: 'review_lookup',
          arguments: JSON.stringify({ path: '/work/private-fixture.txt' }),
        }),
        responseItem({
          type: 'function_call',
          call_id: 'collision',
          namespace: 'mcp__review',
          name,
          arguments: JSON.stringify(args),
        }),
        responseItem({
          type: 'function_call',
          call_id: 'legacy',
          name: 'mcp__review__legacy_lookup',
          arguments: JSON.stringify({ path: '/work/legacy.txt' }),
        }),
      ];
      const filePath = writeFile(
        path.join(tempHome, 'rollout.jsonl'),
        prefix + records.join('\n') + '\n',
      );
      const full = await adapter.parseFullSession(filePath);
      const summary = await adapter.getSummary({ filePath, providerName: 'codex', kind: 'file' });
      const slice = await parseCodexJsonl(filePath, { byteOffset: Buffer.byteLength(prefix) });
      const expected = [
        { toolCallId: 'legacy', label: 'legacy_lookup' },
        { toolCallId: 'collision', label: name },
        { toolCallId: 'lookup', label: 'review_lookup' },
      ];

      expect(full.messages[1].toolCalls[0]).toMatchObject({
        name: 'review_lookup',
        namespace: 'mcp__review',
      });
      expect(summary.laneSeed.recentSteps).toEqual(expected);
      expect(readTurnSteps(full.messages, 'codex')).toEqual(expected);
      expect(readTurnSteps(slice.messages, 'codex')).toEqual(expected);
    } finally {
      cleanup();
    }
  });
});
