import { createHash } from 'node:crypto';
import {
  type FinalAnswer,
  isReportIdentifier,
  isReportText,
  MAX_REPORT_TEXT_BYTES,
} from '../../sessions/services/agent-report-text';

type Fields = Record<string, unknown>;
type Pending =
  | { provider: 'codex'; id: string; text?: string }
  | { provider: 'claude'; id: string; text: string; bytes: number }
  | { provider: 'copilot'; id: string; round: string; text?: string };

export interface AnswerState {
  pending?: Pending;
  recent: Set<string>;
  foreignSession: boolean;
  unknownClaudeMessage: boolean;
}

const RECENT_IDS = 128;

function fields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function visible(value: Fields): boolean {
  return (
    !value.isMeta &&
    !value.isSidechain &&
    !value.isCompactSummary &&
    !value.isSynthetic &&
    !value.isApiErrorMessage &&
    !value.isInternal &&
    !value.parentToolCallId &&
    value.model !== '<synthetic>' &&
    value.isVisible !== false
  );
}

function successful(value: Fields): boolean {
  return (
    !value.error &&
    !value.aborted &&
    !value.cancelled &&
    value.success !== false &&
    (value.status === undefined || value.status === 'completed' || value.status === 'success')
  );
}

function blocks(content: unknown, type: string): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (fields(block) && block.type === type && visible(block) && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function codexUserInput(type: unknown, p: Fields): boolean {
  if (!successful(p)) return false;
  if (type === 'event_msg') {
    return (
      p.type === 'user_message' &&
      (p.role === undefined || p.role === 'user') &&
      typeof p.message === 'string'
    );
  }
  return (
    type === 'response_item' &&
    p.type === 'message' &&
    p.role === 'user' &&
    Array.isArray(p.content) &&
    p.content.length > 0 &&
    p.content.every(
      (block) =>
        fields(block) &&
        ((block.type === 'input_text' && typeof block.text === 'string') ||
          (block.type === 'input_image' && typeof block.image_url === 'string')),
    )
  );
}

export class FinalAnswerCollector {
  readonly finals: FinalAnswer[] = [];
  readonly state: AnswerState;

  constructor(
    private readonly provider: string,
    private readonly sessionId?: string,
    previous?: AnswerState,
  ) {
    this.state = {
      pending: previous?.pending,
      recent: new Set(previous?.recent),
      foreignSession: previous?.foreignSession ?? false,
      unknownClaudeMessage: previous?.unknownClaudeMessage ?? false,
    };
  }

  private remember(key: string): boolean {
    const { recent } = this.state;
    if (recent.has(key)) return false;
    recent.add(key);
    if (recent.size > RECENT_IDS) {
      const oldest = recent.values().next();
      if (!oldest.done) recent.delete(oldest.value);
    }
    return true;
  }

  private complete(turnId: string, timestamp: unknown, text: unknown): void {
    this.state.pending = undefined;
    if (!isReportText(text) || typeof timestamp !== 'string') return;
    const time = Date.parse(timestamp);
    if (Number.isFinite(time) && this.remember(turnId)) {
      this.finals.push({ turnId, completedAt: new Date(time).toISOString(), text });
    }
  }

  discardRecord(): void {
    this.discardPending();
    // An unreadable record can be the first part of a Claude message. Until a user
    // boundary, the next assistant ID could belong to that incomplete message.
    if (this.provider === 'claude') this.state.unknownClaudeMessage = true;
  }

  /** A newline closes a JSON record, not necessarily the Claude message. Keep only the
   * last ID so a later end_turn cannot publish a suffix from before the history fence. */
  fenceClaudeHistory(tail: string, partial: boolean): void {
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= (partial ? 1 : 0); i--) {
      if (!lines[i].trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        return this.discardRecord();
      }
      if (!fields(entry) || entry.isSidechain || entry.isMeta) continue;
      if (entry.type === 'user') return;
      if (entry.type === 'assistant') {
        if (!fields(entry.message) || !isReportIdentifier(entry.message.id))
          return this.discardRecord();
        this.remember(entry.message.id);
        return;
      }
    }
    if (partial) this.discardRecord();
  }

  private discardPending(): void {
    const { pending } = this.state;
    if (pending?.provider === 'claude') this.remember(pending.id);
    this.state.pending = undefined;
  }

  consume(line: string, inputOnly = false): void {
    if (!inputOnly && !line.trim()) return;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return this.discardRecord();
    }
    if (!fields(entry) || typeof entry.type !== 'string') return this.discardRecord();
    if (this.sessionId) {
      // Codex and Copilot identify the whole stream in a header. Claude stamps each entry.
      if (this.provider === 'codex' && entry.type === 'session_meta') {
        this.state.foreignSession = !fields(entry.payload) || entry.payload.id !== this.sessionId;
      } else if (this.provider === 'copilot' && entry.type === 'session.start') {
        this.state.foreignSession = !fields(entry.data) || entry.data.sessionId !== this.sessionId;
      }
      if (
        this.state.foreignSession ||
        (entry.sessionId !== undefined && entry.sessionId !== this.sessionId)
      ) {
        return this.discardPending();
      }
    }
    switch (this.provider) {
      case 'codex':
        return this.codex(entry, inputOnly);
      case 'claude':
        return this.claude(entry);
      case 'copilot':
        return this.copilot(entry);
      case 'agy':
        return this.agy(entry);
    }
  }

  private agy(entry: Fields): void {
    const index = entry.step_index;
    if (
      !isReportIdentifier(this.sessionId) ||
      entry.type !== 'PLANNER_RESPONSE' ||
      entry.status !== 'DONE' ||
      entry.source !== 'MODEL' ||
      !visible(entry) ||
      typeof index !== 'number' ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      return;
    const tools = entry.tool_calls;
    if (tools !== undefined && (!Array.isArray(tools) || tools.length > 0)) return;

    // A rollback keeps the DevChain session but can reuse a step in a new conversation.
    const turnId = createHash('sha256')
      .update(JSON.stringify(['agy', this.sessionId, index]))
      .digest('base64url');
    this.complete(turnId, entry.created_at, entry.content);
  }

  private codex(entry: Fields, inputOnly: boolean): void {
    const p = entry.payload;
    if (!fields(p) || !visible(entry) || !visible(p)) return this.discardPending();
    if (
      inputOnly &&
      (!codexUserInput(entry.type, p) ||
        (p.session_id !== undefined && p.session_id !== this.sessionId) ||
        (entry.turn_id !== undefined && entry.turn_id !== this.state.pending?.id))
    ) {
      return this.discardRecord();
    }
    if (entry.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started')) {
      this.state.pending =
        isReportIdentifier(p.turn_id) && p.success !== false && !p.error
          ? { provider: 'codex', id: p.turn_id }
          : undefined;
      return;
    }
    const { pending } = this.state;
    if (pending?.provider !== 'codex') return;
    if (p.turn_id !== undefined && p.turn_id !== pending.id) return this.discardPending();
    // Codex writes usage between the final response item and its completion event.
    if (entry.type === 'token_usage_record' && p.turn_id === pending.id) return;
    if (entry.type === 'event_msg') {
      if (p.type === 'task_complete' || p.type === 'turn_complete') {
        // last_agent_message also repeats commentary-only replies. Use it only to
        // reject contradictions, never to supply missing final_answer text.
        if (
          p.turn_id !== pending.id ||
          !successful(p) ||
          (p.last_agent_message != null && p.last_agent_message !== pending.text)
        ) {
          return this.discardPending();
        }
        return this.complete(pending.id, entry.timestamp, pending.text);
      }
      if (
        p.type === 'turn_aborted' ||
        p.type === 'task_aborted' ||
        p.type === 'error' ||
        p.type === 'turn_failed' ||
        p.type === 'task_failed'
      ) {
        return this.discardPending();
      }
      if (p.type === 'token_count' || (p.type === 'agent_message' && p.phase === 'final_answer')) {
        return;
      }
    } else if (
      entry.type === 'response_item' &&
      p.type === 'message' &&
      p.role === 'assistant' &&
      p.phase === 'final_answer'
    ) {
      const text = blocks(p.content, 'output_text');
      if (!isReportText(text) || !successful(p) || (pending.text && pending.text !== text)) {
        return this.discardPending();
      }
      this.state.pending = { ...pending, text };
      return;
    } else if (entry.type === 'session_meta') {
      return this.discardPending();
    }
    // A tool or intermediate response after a candidate invalidates it. A later
    // explicit final in this same turn can still supply the answer.
    this.state.pending = { provider: 'codex', id: pending.id };
  }

  private claude(entry: Fields): void {
    if (entry.isSidechain) return;
    if (
      entry.type === 'user' ||
      (entry.type === 'attachment' &&
        fields(entry.attachment) &&
        entry.attachment.commandMode === 'prompt')
    ) {
      if (!entry.isMeta) this.state.unknownClaudeMessage = false;
      return this.discardPending();
    }
    if (entry.type === 'summary' || entry.type === 'system') return this.discardPending();
    if (entry.type !== 'assistant') return;
    const message = entry.message;
    if (!fields(message) || !isReportIdentifier(message.id)) return this.discardRecord();
    const id = message.id;
    if (this.state.unknownClaudeMessage) {
      if (visible(entry) && visible(message) && message.role === 'assistant') {
        this.state.unknownClaudeMessage = false;
        this.remember(id);
      }
      return;
    }
    if (this.state.recent.has(id)) return;
    if (isReportIdentifier(entry.uuid) && !this.remember('entry:' + entry.uuid)) return;
    const { pending } = this.state;
    const previous = pending?.provider === 'claude' && pending.id === id ? pending : undefined;
    if (!previous) this.discardPending();
    const content = message.content;
    const stop = message.stop_reason;
    if (
      message.role !== 'assistant' ||
      !visible(entry) ||
      !visible(message) ||
      (stop != null && stop !== 'end_turn') ||
      (Array.isArray(content) &&
        content.some(
          (b) =>
            fields(b) &&
            (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'tool_result'),
        ))
    ) {
      this.remember(id);
      return this.discardPending();
    }
    const part = typeof content === 'string' ? content : blocks(content, 'text');
    const separator = previous?.text && part ? '\n' : '';
    const bytes = (previous?.bytes ?? 0) + separator.length + Buffer.byteLength(part);
    if (bytes > MAX_REPORT_TEXT_BYTES) {
      this.remember(id);
      return this.discardPending();
    }
    const text = (previous?.text ?? '') + separator + part;
    if (stop === 'end_turn') return this.complete(id, entry.timestamp, text);
    this.state.pending = { provider: 'claude', id, text, bytes };
  }

  private copilot(entry: Fields): void {
    const data = entry.data;
    if (!fields(data) || !visible(entry) || !visible(data) || !successful(data)) {
      return this.discardPending();
    }
    if (entry.type === 'assistant.turn_start') {
      // Copilot restarts the round counter at zero for each interaction.
      this.state.pending =
        isReportIdentifier(data.interactionId) && isReportIdentifier(data.turnId)
          ? { provider: 'copilot', id: data.interactionId, round: data.turnId }
          : undefined;
      return;
    }
    const { pending } = this.state;
    if (pending?.provider !== 'copilot') return;
    if (
      data.turnId !== pending.round ||
      (data.interactionId !== undefined && data.interactionId !== pending.id)
    ) {
      return this.discardPending();
    }
    if (
      entry.type === 'assistant.message' &&
      data.interactionId === pending.id &&
      Array.isArray(data.toolRequests) &&
      !data.toolRequests.length &&
      isReportText(data.content) &&
      data.isFinal !== false &&
      !pending.text
    ) {
      this.state.pending = { ...pending, text: data.content };
    } else if (entry.type === 'assistant.turn_end') {
      this.complete(pending.id, entry.timestamp, pending.text);
    } else {
      this.discardPending();
    }
  }
}
