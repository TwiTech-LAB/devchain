import { createTestDatabase } from '../../../../common/test/test-database.helper';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { LocalStorageService } from '../local-storage.service';
import type { Project, Provider, AgentProfile, Agent } from '../../models/domain.models';

describe('SessionStorageDelegate (integration)', () => {
  let sqlite: Database.Database;
  let db: BetterSQLite3Database;
  let service: LocalStorageService;

  beforeEach(() => {
    sqlite = createTestDatabase().sqlite;
    db = drizzle(sqlite);
    sqlite.pragma('foreign_keys = ON');
    service = new LocalStorageService(db);
  });

  afterEach(() => {
    sqlite.close();
  });

  // --- Seed helpers ---

  async function seedProject(name = 'Test Project'): Promise<Project> {
    return service.createProject({
      name,
      rootPath: `/tmp/${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}`,
      description: null,
      isTemplate: false,
    });
  }

  async function seedFullAgent(
    projectId: string,
    agentName = 'Agent-1',
    familySlug: string | null = null,
  ): Promise<{ agent: Agent; profile: AgentProfile; provider: Provider; configId: string }> {
    const provider = await service.createProvider({
      name: `provider-${agentName}-${randomUUID().slice(0, 6)}`,
    });
    const profile = await service.createAgentProfile({
      projectId,
      name: `profile-${agentName}`,
      familySlug,
    });
    const config = await service.createProfileProviderConfig({
      profileId: profile.id,
      providerId: provider.id,
      name: `config-${agentName}`,
      options: null,
      env: null,
    });
    const agent = await service.createAgent({
      projectId,
      profileId: profile.id,
      name: agentName,
      providerConfigId: config.id,
    });
    return { agent, profile, provider, configId: config.id };
  }

  function insertSession(agentId: string, status: 'running' | 'stopped' | 'failed'): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO sessions (id, agent_id, status, started_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, agentId, status, now, now, now);
    return id;
  }

  function insertTranscript(sessionId: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO transcripts (id, session_id, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, sessionId, 'test transcript content', now, now);
    return id;
  }

  function insertSessionInvite(
    sessionId: string,
    agentId: string,
    threadId: string,
    messageId: string,
  ): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO chat_thread_session_invites (id, thread_id, agent_id, session_id, invite_message_id, sent_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, threadId, agentId, sessionId, messageId, now);
    return id;
  }

  function createChatThread(projectId: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO chat_threads (id, project_id, created_by_type, created_at, updated_at)
         VALUES (?, ?, 'system', ?, ?)`,
      )
      .run(id, projectId, now, now);
    return id;
  }

  function createChatMember(threadId: string, agentId: string): void {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO chat_members (thread_id, agent_id, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(threadId, agentId, now);
  }

  function createChatMessage(threadId: string, agentId: string): string {
    const id = randomUUID();
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO chat_messages (id, thread_id, author_type, author_agent_id, content, created_at)
         VALUES (?, ?, 'agent', ?, 'test message', ?)`,
      )
      .run(id, threadId, agentId, now);
    return id;
  }

  function getSessionRow(sessionId: string): Record<string, unknown> | undefined {
    return sqlite.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as
      | Record<string, unknown>
      | undefined;
  }

  function getTranscriptRow(transcriptId: string): Record<string, unknown> | undefined {
    return sqlite.prepare('SELECT * FROM transcripts WHERE id = ?').get(transcriptId) as
      | Record<string, unknown>
      | undefined;
  }

  function getInvitesBySessionId(sessionId: string): unknown[] {
    return sqlite
      .prepare('SELECT * FROM chat_thread_session_invites WHERE session_id = ?')
      .all(sessionId);
  }

  // ==========================================
  // parkSessionsFromAgents
  // ==========================================

  function seedPending(projectId: string, sessionId: string) {
    sqlite
      .prepare(
        "INSERT INTO usage_runs(id,project_id,session_id,ordinal,kind,started_at,updated_at,capture_state) VALUES (?,?,?,0,'launch','0','0','final_pending')",
      )
      .run(sessionId, projectId, sessionId);
    sqlite
      .prepare(
        "INSERT INTO usage_run_models(run_id,observed_model,model_evidence,input) VALUES (?,'model','request',30)",
      )
      .run(sessionId);
  }
  function expectSealed(sessionId: string) {
    expect(
      sqlite
        .prepare(
          'SELECT capture_state,limitations,input FROM usage_runs JOIN usage_run_models ON run_id=id WHERE session_id=?',
        )
        .get(sessionId),
    ).toEqual({ capture_state: 'partial', limitations: '["source_gone_at_cleanup"]', input: 30 });
  }

  describe('parkSessionsFromAgents', () => {
    it('returns empty map for empty agentIds (no-op)', async () => {
      const result = await service.parkSessionsFromAgents([]);
      expect(result).toEqual(new Map());
    });

    it('returns only completed sessions; running sessions remain attached', async () => {
      const project = await seedProject();
      const { agent } = await seedFullAgent(project.id, 'A1');

      const stoppedId = insertSession(agent.id, 'stopped');
      const failedId = insertSession(agent.id, 'failed');
      const runningId = insertSession(agent.id, 'running');

      seedPending(project.id, stoppedId);
      const result = await service.parkSessionsFromAgents([agent.id]);
      expectSealed(stoppedId);

      const parkedIds = result.get(agent.id) ?? [];
      expect(parkedIds).toHaveLength(2);
      expect(parkedIds).toContain(stoppedId);
      expect(parkedIds).toContain(failedId);
      expect(parkedIds).not.toContain(runningId);

      const stoppedRow = getSessionRow(stoppedId);
      expect(stoppedRow?.agent_id).toBeNull();

      const failedRow = getSessionRow(failedId);
      expect(failedRow?.agent_id).toBeNull();

      const runningRow = getSessionRow(runningId);
      expect(runningRow?.agent_id).toBe(agent.id);
    });

    it('groups results by old agentId and advances updated_at', async () => {
      const project = await seedProject();
      const { agent: a1 } = await seedFullAgent(project.id, 'A1');
      const { agent: a2 } = await seedFullAgent(project.id, 'A2');

      const s1 = insertSession(a1.id, 'stopped');
      const s2 = insertSession(a1.id, 'failed');
      const s3 = insertSession(a2.id, 'stopped');

      const beforePark = getSessionRow(s1)?.updated_at as string;

      await new Promise((r) => setTimeout(r, 10));

      const result = await service.parkSessionsFromAgents([a1.id, a2.id]);

      expect(result.size).toBe(2);
      expect(result.get(a1.id)).toEqual(expect.arrayContaining([s1, s2]));
      expect(result.get(a2.id)).toEqual([s3]);

      const afterPark = getSessionRow(s1)?.updated_at as string;
      expect(afterPark > beforePark).toBe(true);
    });
  });

  // ==========================================
  // applySessionPlan
  // ==========================================

  describe('applySessionPlan', () => {
    // One facade call checks the empty-plan result without running an import.
    it('returns zero counts for an empty plan', async () => {
      await expect(service.applySessionPlan([], [])).resolves.toEqual({
        byName: 0,
        byFamily: 0,
        deleted: 0,
      });
    });

    // SQLite exposes actual write counts and transcript cascades.
    it('reassigns sessions and deletes sessions with transcripts and invites', async () => {
      const project = await seedProject();
      const { agent: oldAgent } = await seedFullAgent(project.id, 'OldAgent');
      const { agent: newAgent } = await seedFullAgent(project.id, 'NewAgent', 'équipe');

      const keepId = insertSession(oldAgent.id, 'stopped');
      const familyId = insertSession(oldAgent.id, 'failed');
      const deleteId = insertSession(oldAgent.id, 'failed');

      const transcriptId = insertTranscript(deleteId);

      const threadId = createChatThread(project.id);
      createChatMember(threadId, oldAgent.id);
      const messageId = createChatMessage(threadId, oldAgent.id);
      insertSessionInvite(deleteId, oldAgent.id, threadId, messageId);

      // Park first (set agent_id = NULL)
      await service.parkSessionsFromAgents([oldAgent.id]);
      for (const id of [keepId, familyId, deleteId]) seedPending(project.id, id);

      await expect(
        service.applySessionPlan(
          [{ sessionId: keepId, newAgentId: newAgent.id }],
          [deleteId],
          [{ projectId: project.id, familySlug: '\tÉQUIPE ', sessionIds: [familyId] }],
        ),
      ).resolves.toEqual({ byName: 1, byFamily: 1, deleted: 1 });

      for (const id of [keepId, familyId, deleteId]) expectSealed(id);
      // Reassigned session points to new agent
      const keptRow = getSessionRow(keepId);
      expect(keptRow?.agent_id).toBe(newAgent.id);
      expect(getSessionRow(familyId)?.agent_id).toBe(newAgent.id);

      // Deleted session is gone
      expect(getSessionRow(deleteId)).toBeUndefined();

      // Transcript cascaded
      expect(getTranscriptRow(transcriptId)).toBeUndefined();

      // Invite cleaned up
      expect(getInvitesBySessionId(deleteId)).toHaveLength(0);
    });

    // SQLite is the first layer that can verify the enabled flag and collation in the heir query.
    it('applies a family-only plan by enabled status, lowercased name, and ID', async () => {
      const project = await seedProject();
      const { agent: old } = await seedFullAgent(project.id, 'Old');
      const {
        agent: first,
        profile,
        configId,
      } = await seedFullAgent(project.id, 'Alpha', 'family');
      const createMember = (name: string) =>
        service.createAgent({
          projectId: project.id,
          profileId: profile.id,
          providerConfigId: configId,
          name,
        });
      const second = await createMember('Second');
      const [heirId, otherId] = [first.id, second.id].sort();
      const rename = sqlite.prepare('UPDATE agents SET name = ? WHERE id = ?');
      rename.run('alpha', heirId);
      rename.run('ALPHA', otherId);
      await createMember('Beta');
      const disabled = await createMember('Aardvark');
      sqlite.prepare('UPDATE agents SET disabled = 1 WHERE id = ?').run(disabled.id);
      const sessionId = insertSession(old.id, 'stopped');
      await service.parkSessionsFromAgents([old.id]);
      sqlite
        .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
        .run('2020-01-01T00:00:00.000Z', sessionId);

      await expect(
        service.applySessionPlan(
          [],
          [],
          [{ projectId: project.id, familySlug: 'family', sessionIds: [sessionId] }],
        ),
      ).resolves.toEqual({ byName: 0, byFamily: 1, deleted: 0 });
      expect(getSessionRow(sessionId)?.agent_id).toBe(heirId);
      expect(getSessionRow(sessionId)?.updated_at).not.toBe('2020-01-01T00:00:00.000Z');
    });

    // SQLite is needed to verify project filtering and invite cleanup for a deleted session.
    it.each<string | null>(['remote-family', ' \t ', null])(
      'deletes the session and its invites for an unmatched, blank or null slug (%j)',
      async (familySlug) => {
        const project = await seedProject();
        const otherProject = await seedProject('Other Project');
        const { agent: old } = await seedFullAgent(project.id, 'Old');
        await seedFullAgent(otherProject.id, 'Other', 'remote-family');
        const sessionId = insertSession(old.id, 'failed');
        const threadId = createChatThread(project.id);
        const messageId = createChatMessage(threadId, old.id);
        insertSessionInvite(sessionId, old.id, threadId, messageId);
        await service.parkSessionsFromAgents([old.id]);

        await expect(
          service.applySessionPlan(
            [],
            [],
            [{ projectId: project.id, familySlug, sessionIds: [sessionId] }],
          ),
        ).resolves.toEqual({ byName: 0, byFamily: 0, deleted: 1 });
        expect(getSessionRow(sessionId)).toBeUndefined();
        expect(getInvitesBySessionId(sessionId)).toHaveLength(0);
      },
    );

    it('groups multiple sessions reassigning to same new agent', async () => {
      const project = await seedProject();
      const { agent: old } = await seedFullAgent(project.id, 'Old');
      const { agent: target } = await seedFullAgent(project.id, 'Target');

      const s1 = insertSession(old.id, 'stopped');
      const s2 = insertSession(old.id, 'stopped');

      await service.parkSessionsFromAgents([old.id]);

      await service.applySessionPlan(
        [
          { sessionId: s1, newAgentId: target.id },
          { sessionId: s2, newAgentId: target.id },
        ],
        [],
      );

      expect(getSessionRow(s1)?.agent_id).toBe(target.id);
      expect(getSessionRow(s2)?.agent_id).toBe(target.id);
    });
  });
});
