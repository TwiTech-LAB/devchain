import { z } from 'zod';
import { MAX_RUNTIME_CONTEXT_WINDOW_TOKENS } from '../../runtime-context-capture/runtime-context-capture.types';

/**
 * Incoming hook event payload from a provider relay script.
 * The relay augments the provider's hook JSON with env-derived fields.
 *
 * `hookEventName` is the discriminator. These variants are accepted:
 *  - `SessionStart`  — session lifecycle start; requires `source`. Claude + Copilot + Devin.
 *  - `UserPromptSubmit` — the provider accepted a prompt; a turn starts (busy). Claude + Devin.
 *  - `Stop`          — agent finished a turn (Claude `Stop`, Copilot `agentStop`, Devin `Stop`);
 *                      the turn ends (idle). Carries `transcriptPath` + `stopReason`.
 *  - `PreToolUse`    — matched to `AskUserQuestion`; carries the pending questions.
 *  - `PostToolUse`   — matched to `AskUserQuestion`; reconciliation (resolved).
 *  - `PermissionRequest` — an agent of Claude asks for a permission. Only the name of the tool.
 *  - `SubagentStop`  — a sub-agent of Claude ended its turn. It can go on with the same ID.
 *  - `DevinPrompt` — only the identity and time of a question or permission hook.
 *  - `StatusLine`     — minimal direct-Claude runtime context report.
 *
 * Each variant is `.strict()`: unknown keys are rejected. The Claude ingestion
 * contract is byte-for-byte backward compatible — `claudeSessionId` is still
 * required on the Claude-only tool variants (`PreToolUse`/`PostToolUse`), and the
 * provider-neutral fields below are additive (absent ⇒ legacy Claude relay).
 */

/**
 * Fields injected by the relay from DEVCHAIN_* env vars, shared by all variants.
 * Session identity is provider-neutral: legacy Claude relays send `claudeSessionId`
 * (added per-variant below); provider-neutral relays (Copilot, Devin) send `providerSessionId`.
 */
const baseInjectedFields = {
  /** Provider that produced this hook (absent ⇒ `claude`, the legacy relay). */
  providerName: z.string().min(1).optional(),
  /** Provider-native session id (e.g. Copilot's `session_id`) — successor to `claudeSessionId`. */
  providerSessionId: z.string().min(1).optional(),
  /** tmux session name where the provider CLI is running */
  tmuxSessionName: z.string().min(1),
  /** DevChain project UUID */
  projectId: z.string().uuid(),
  /** DevChain agent UUID (nullable if not associated) */
  agentId: z.string().uuid().nullable(),
  /** DevChain session UUID (nullable — may not exist yet at hook time) */
  sessionId: z.string().uuid().nullable(),
} as const;

/**
 * `claudeSessionId` required — kept on the Claude-only tool variants so the
 * existing AskUserQuestion ingestion + pending-store path is byte-for-byte unchanged.
 */
const claudeSessionIdRequired = { claudeSessionId: z.string().min(1) } as const;

/**
 * `claudeSessionId` optional — on the cross-provider lifecycle variants
 * (`SessionStart`/`Stop`). Copilot and Devin omit it and send `providerSessionId`
 * instead; Claude still always sends it, so existing Claude payloads validate
 * unchanged.
 */
const claudeSessionIdOptional = { claudeSessionId: z.string().min(1).optional() } as const;

/** Optional Claude-provided metadata shared by all variants. */
const claudeMetaFields = {
  /** Model name (varies across Claude Code versions) */
  model: z.string().max(200).optional(),
  /** Permission mode (e.g. "default", "plan") */
  permissionMode: z.string().max(100).optional(),
  /** Transcript file path */
  transcriptPath: z.string().max(1000).optional(),
} as const;

/**
 * When the provider fired the hook, stamped by the relay (epoch ms). The relays post turn hooks
 * without waiting, so two may arrive out of order; the stamp keeps them ordered. The stamp also
 * identifies a hook from a runtime that a rollback replaced (`HooksService.fenceRuntime`).
 */
const firedAtFields = {
  firedAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
} as const;

export const SessionStartHookSchema = z
  .object({
    hookEventName: z.literal('SessionStart'),
    /**
     * Session source — how the session was initiated.
     * Claude: "startup" | "resume" | "clear" | "compact". Copilot: "new" | "resume" | "startup".
     * Devin: "startup" | "resume".
     */
    source: z.string().min(1),
    ...firedAtFields,
    ...claudeMetaFields,
    ...claudeSessionIdOptional,
    ...baseInjectedFields,
  })
  .strict();

export const UserPromptSubmitHookSchema = z
  .object({
    hookEventName: z.literal('UserPromptSubmit'),
    ...firedAtFields,
    ...claudeMetaFields,
    ...claudeSessionIdOptional,
    ...baseInjectedFields,
  })
  .strict();

export const MAX_BACKGROUND_TASKS = 256;
export const MAX_BACKGROUND_FIELD_LENGTH = 128;
const taskField = z.string().max(MAX_BACKGROUND_FIELD_LENGTH).regex(/\S/);
// An oversized list must not allocate a validation error per task or reject the Stop.
const backgroundTasks = z.preprocess(
  (value) => (Array.isArray(value) && value.length <= MAX_BACKGROUND_TASKS ? value : undefined),
  z
    .array(z.object({ id: taskField, type: taskField }).strict())
    .optional()
    .catch(undefined),
);

export const StopHookSchema = z
  .object({
    hookEventName: z.literal('Stop'),
    backgroundTasks,
    /** Why the turn ended (e.g. Copilot "end_turn"). Optional — providers may omit it. */
    stopReason: z.string().min(1).optional(),
    ...firedAtFields,
    ...claudeMetaFields,
    ...claudeSessionIdOptional,
    ...baseInjectedFields,
  })
  .strict();

export const DevinPromptHookSchema = z
  .object({
    hookEventName: z.literal('DevinPrompt'),
    event: z.enum(['PreToolUse', 'PostToolUse', 'PermissionRequest']),
    sessionId: z.string().uuid(),
    providerSessionId: z.string().min(1).max(200),
    toolName: z.string().min(1).max(1000),
    toolUseId: z.string().min(1).max(200).nullish(),
    firedAtMs: firedAtFields.firedAtMs.unwrap(),
  })
  .strict();

export const PreToolUseHookSchema = z
  .object({
    hookEventName: z.literal('PreToolUse'),
    /** Tool about to run (relay matcher restricts this to "AskUserQuestion"). */
    toolName: z.string().min(1),
    /** Raw tool input object, including the questions. */
    toolInput: z.record(z.unknown()),
    /** Claude tool-use id correlating Pre/Post for the same call. */
    toolUseId: z.string().min(1),
    ...firedAtFields,
    ...claudeMetaFields,
    ...claudeSessionIdRequired,
    ...baseInjectedFields,
  })
  .strict();

export const PostToolUseHookSchema = z
  .object({
    hookEventName: z.literal('PostToolUse'),
    toolName: z.string().min(1),
    toolInput: z.record(z.unknown()),
    toolUseId: z.string().min(1),
    /** The question receipt contains only answers. Older relays may send a string or a truncated result. */
    toolResponse: z.union([z.string(), z.record(z.unknown())]).optional(),
    ...firedAtFields,
    ...claudeMetaFields,
    ...claudeSessionIdRequired,
    ...baseInjectedFields,
  })
  .strict();

/** The sub-agent of Claude. `agentId` is the DevChain agent. */
const subagentId = z.string().min(1).max(200);

/**
 * It has no field for the tool call, so a relay that sends one is refused. A sub-agent without a
 * type is an internal helper of Claude.
 */
export const PermissionRequestHookSchema = z
  .object({
    hookEventName: z.literal('PermissionRequest'),
    toolName: z.string().min(1).max(1000),
    subagentId: subagentId.optional(),
    subagentType: z.string().min(1).max(1000).optional(),
    ...firedAtFields,
    ...claudeSessionIdRequired,
    ...baseInjectedFields,
  })
  .strict();

export const SubagentStopHookSchema = z
  .object({
    hookEventName: z.literal('SubagentStop'),
    subagentId,
    subagentType: z.string().min(1).max(1000).optional(),
    ...firedAtFields,
    ...claudeSessionIdRequired,
    ...baseInjectedFields,
  })
  .strict();

export const StatusLineHookSchema = z
  .object({
    hookEventName: z.literal('StatusLine'),
    sessionId: z.string().uuid(),
    epoch: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    claudeSessionId: z.string().min(1).max(200),
    modelId: z.string().min(1).max(200),
    contextWindowTokens: z.number().int().positive().max(MAX_RUNTIME_CONTEXT_WINDOW_TOKENS),
  })
  .strict();

export const HookEventSchema = z
  .discriminatedUnion('hookEventName', [
    SessionStartHookSchema,
    UserPromptSubmitHookSchema,
    StopHookSchema,
    DevinPromptHookSchema,
    PreToolUseHookSchema,
    PostToolUseHookSchema,
    PermissionRequestHookSchema,
    SubagentStopHookSchema,
    StatusLineHookSchema,
  ])
  .refine(
    (data) =>
      data.hookEventName !== 'DevinPrompt' ||
      data.event === 'PermissionRequest' ||
      data.toolUseId != null,
    { path: ['toolUseId'], message: 'A question requires a tool use ID' },
  );

export type SessionStartHookEvent = z.infer<typeof SessionStartHookSchema>;
export type UserPromptSubmitHookEvent = z.infer<typeof UserPromptSubmitHookSchema>;
export type StopHookEvent = z.infer<typeof StopHookSchema>;
export type DevinPromptHookEvent = z.infer<typeof DevinPromptHookSchema>;
export type PreToolUseHookEvent = z.infer<typeof PreToolUseHookSchema>;
export type PostToolUseHookEvent = z.infer<typeof PostToolUseHookSchema>;
export type PermissionRequestHookEvent = z.infer<typeof PermissionRequestHookSchema>;
export type SubagentStopHookEvent = z.infer<typeof SubagentStopHookSchema>;
export type StatusLineHookEvent = z.infer<typeof StatusLineHookSchema>;
export type HookEventData = z.infer<typeof HookEventSchema>;

/**
 * Response shape returned to the relay script.
 * Extensible — future enrichments add fields to `data`.
 */
export interface HookEventResponse {
  ok: boolean;
  handled: boolean;
  data: Record<string, unknown>;
}
