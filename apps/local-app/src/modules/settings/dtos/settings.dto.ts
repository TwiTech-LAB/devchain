import { z } from 'zod';
import { PresetTeamConfigsSchema, ProviderUsageSettingsSchema } from '@devchain/shared';
import {
  MAX_ACTIVITY_IDLE_TIMEOUT_MS,
  MAX_MESSAGE_POOL_DELAY_MS,
  MAX_MESSAGE_POOL_MAX_MESSAGES,
  MAX_MESSAGE_POOL_MAX_WAIT_MS,
  MAX_TERMINAL_SCROLLBACK,
  MAX_TERMINAL_SEED_MAX_BYTES,
  MIN_ACTIVITY_IDLE_TIMEOUT_MS,
  MIN_MESSAGE_POOL_DELAY_MS,
  MIN_MESSAGE_POOL_MAX_MESSAGES,
  MIN_MESSAGE_POOL_MAX_WAIT_MS,
  MIN_TERMINAL_SCROLLBACK,
  MIN_TERMINAL_SEED_MAX_BYTES,
  TERMINAL_INPUT_MODES,
} from '../services/settings.constants';

const EventTemplateSchema = z.object({
  template: z.string().nullable().optional(),
});

const EventsSettingsSchema = z.object({
  epicAssigned: EventTemplateSchema.optional(),
});

// Terminal settings exposed via API
// Note: engine selector removed (Chat Mode only); seedingMode hidden (defaults to tmux)
const TerminalSettingsSchema = z.object({
  scrollbackLines: z
    .number()
    .int()
    .positive()
    .min(MIN_TERMINAL_SCROLLBACK)
    .max(MAX_TERMINAL_SCROLLBACK)
    .optional(),
  seedingMaxBytes: z
    .number()
    .int()
    .positive()
    .min(MIN_TERMINAL_SEED_MAX_BYTES)
    .max(MAX_TERMINAL_SEED_MAX_BYTES)
    .optional(),
  inputMode: z.enum(TERMINAL_INPUT_MODES).optional(),
  suppressCtrlCWithSelection: z.boolean().optional(),
});

// Auto-clean settings for automatic agent unassignment
const AutoCleanSettingsSchema = z.object({
  // Mapping of projectId -> array of statusIds that trigger auto-clean
  statusIds: z.record(z.string(), z.array(z.string().uuid())).optional(),
});

// Registry template metadata for tracking installed templates per project
const RegistryTemplateMetadataSchema = z.object({
  templateSlug: z.string(),
  /** Template source: 'bundled' (shipped with app), 'registry' (downloaded), or 'file' (external file path) */
  source: z.enum(['bundled', 'registry', 'file']).optional(), // Optional for backward compat, defaults to 'registry'
  /** Installed version - null for bundled templates */
  installedVersion: z.string().nullable(),
  /** Registry URL - null for bundled templates */
  registryUrl: z.string().nullable(),
  installedAt: z.string(), // ISO timestamp
  lastUpdateCheckAt: z.string().optional(), // ISO timestamp
});

// Template preset configuration for agent provider mappings
export const TemplatePresetAgentConfigSchema = z.object({
  agentName: z.string().min(1),
  providerConfigName: z.string().min(1),
  modelOverride: z.string().nullable().optional(),
  effortOverride: z.string().nullable().optional(),
});

export const TemplatePresetSchema = z.object({
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  agentConfigs: z.array(TemplatePresetAgentConfigSchema),
  teamConfigs: PresetTeamConfigsSchema.optional(),
  origin: z.literal('user').optional(),
});

export const PresetInputSchema = TemplatePresetSchema.omit({ origin: true });

// Per-project preset storage: projectId -> array of presets
const ProjectPresetsSchema = z.record(z.string(), z.array(TemplatePresetSchema));

// Per-project active preset tracking: projectId -> preset name (nullable)
const ProjectActivePresetsSchema = z.record(z.string(), z.string().nullable());

// Registry configuration settings
const RegistryConfigSchema = z.object({
  url: z.string().url().optional(),
  cacheDir: z.string().optional(),
  checkUpdatesOnStartup: z.boolean().optional(),
});

const SkillsSettingsSchema = z.object({
  syncOnStartup: z.boolean().optional(),
  sources: z.record(z.string().min(1), z.boolean()).optional(),
});

// Cloud instance settings. `instanceLabel` is the display name this instance
// attests to the bridge tunnel; null falls back to the machine hostname.
const CloudSettingsSchema = z.object({
  instanceLabel: z.string().trim().max(128).nullable().optional(),
});

// Message pool settings for batching messages to agent sessions
const MessagePoolConfigSchema = z.object({
  // Whether message pooling is enabled (default: true)
  enabled: z.boolean().optional(),
  // Debounce delay before flushing in milliseconds (default: 10000)
  delayMs: z
    .number()
    .int()
    .positive()
    .min(MIN_MESSAGE_POOL_DELAY_MS)
    .max(MAX_MESSAGE_POOL_DELAY_MS)
    .optional(),
  // Maximum wait time from first enqueue in milliseconds (default: 30000)
  maxWaitMs: z
    .number()
    .int()
    .positive()
    .min(MIN_MESSAGE_POOL_MAX_WAIT_MS)
    .max(MAX_MESSAGE_POOL_MAX_WAIT_MS)
    .optional(),
  // Maximum messages before forced flush (default: 10)
  maxMessages: z
    .number()
    .int()
    .positive()
    .min(MIN_MESSAGE_POOL_MAX_MESSAGES)
    .max(MAX_MESSAGE_POOL_MAX_MESSAGES)
    .optional(),
  // Separator between concatenated messages (default: '\n---\n')
  separator: z.string().max(100).optional(),
});

const MessagePoolSettingsSchema = MessagePoolConfigSchema.extend({
  // Per-project overrides: projectId -> pool settings
  projects: z.record(z.string(), MessagePoolConfigSchema).optional(),
});

// Messaging delivery settings
const MessagingSettingsSchema = z.object({
  // Whether DevChain types the follow note after a delivered paste (default: true)
  followNote: z.boolean().optional(),
});

export const SettingsSchema = z.object({
  claudeBinaryPath: z.string().optional(),
  codexBinaryPath: z.string().optional(),
  dbPath: z.string().optional(),
  // Deprecated global default; prefer per-project mapping below
  initialSessionPromptId: z.string().uuid().nullable().optional(),
  // Preferred: mapping of projectId -> promptId (string or null)
  initialSessionPromptIds: z.record(z.string(), z.string().uuid().nullable()).optional(),
  // For updates: pair of { projectId, initialSessionPromptId }
  projectId: z.string().optional(),
  events: EventsSettingsSchema.optional(),
  activity: z
    .object({
      idleTimeoutMs: z
        .number()
        .int()
        .positive()
        .min(MIN_ACTIVITY_IDLE_TIMEOUT_MS)
        .max(MAX_ACTIVITY_IDLE_TIMEOUT_MS)
        .optional(),
    })
    .optional(),
  terminal: TerminalSettingsSchema.optional(),
  autoClean: AutoCleanSettingsSchema.optional(),
  messagePool: MessagePoolSettingsSchema.optional(),
  messaging: MessagingSettingsSchema.optional(),
  providerUsage: ProviderUsageSettingsSchema.partial().optional(),
  // Registry configuration
  registry: RegistryConfigSchema.optional(),
  // Skills configuration
  skills: SkillsSettingsSchema.optional(),
  // Cloud instance configuration
  cloud: CloudSettingsSchema.optional(),
  // Per-project template tracking: projectId -> metadata
  registryTemplates: z.record(z.string(), RegistryTemplateMetadataSchema).optional(),
  // Per-project template presets: projectId -> array of presets
  projectPresets: ProjectPresetsSchema.optional(),
  // Per-project active preset tracking: projectId -> preset name
  projectActivePresets: ProjectActivePresetsSchema.optional(),
});

export type SettingsDto = z.infer<typeof SettingsSchema>;
export type MessagePoolSettingsDto = z.infer<typeof MessagePoolSettingsSchema>;
export type MessagingSettingsDto = z.infer<typeof MessagingSettingsSchema>;
export type TerminalSettingsDto = z.infer<typeof TerminalSettingsSchema>;
export type RegistryTemplateMetadataDto = z.infer<typeof RegistryTemplateMetadataSchema>;
export type RegistryConfigDto = z.infer<typeof RegistryConfigSchema>;
export type TemplatePresetAgentConfigDto = z.infer<typeof TemplatePresetAgentConfigSchema>;
export type TemplatePresetDto = z.infer<typeof TemplatePresetSchema>;
