import type {
  OperatorPermissionHead,
  OperatorPermissionIdentity,
} from '../local/delegates/operator-mcp-settings.delegate';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EventsService } from '../../events/services/events.service';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { createLogger } from '../../../common/logging/logger';
import type {
  SettingsDto,
  MessagePoolSettingsDto,
  RegistryTemplateMetadataDto,
  RegistryConfigDto,
  TemplatePresetDto,
} from '../dtos/settings.dto';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import {
  OperatorRoutineAnswersDelegate,
  type RoutineAnswersChange,
} from '../local/delegates/operator-routine-answers.delegate';
import { PresetSettingsDelegate } from '../local/delegates/preset-settings.delegate';
import { CoreSettingsDelegate } from '../local/delegates/core-settings.delegate';
import { MessagePoolSettingsDelegate } from '../local/delegates/message-pool-settings.delegate';
import { RegistrySettingsDelegate } from '../local/delegates/registry-settings.delegate';
import {
  OperatorMcpSettingsDelegate,
  type OperatorMcpSettings,
} from '../local/delegates/operator-mcp-settings.delegate';
import {
  OperatorPublicSettingsDelegate,
  type HostOperatorPublicSettingsSnapshot,
} from '../local/delegates/operator-public-settings.delegate';
import {
  OperatorVmBindingsDelegate,
  type OperatorVmBinding,
} from '../local/delegates/operator-vm-bindings.delegate';
import {
  type HomePushedSkillSource,
  type CompletedSkillSync,
  SkillsSettingsDelegate,
} from '../local/delegates/skills-settings.delegate';
import { ProviderCliSettingsDelegate } from '../local/delegates/provider-cli-settings.delegate';
import { GithubStarSettingsDelegate } from '../local/delegates/github-star-settings.delegate';
import { assertProjectMapsReadable, readProjectMap } from '../local/project-settings-slices';
import type { GithubStarState } from '../../github-star/github-star.dto';
import type {
  OperatorVmDirectory,
  OperatorVmProgress,
  OperatorVmPermission,
  ProviderCliVersionEntry,
  ProviderCliVersionSettingsMap,
  ProjectReplicaSettingKey,
  ProviderUsageSettings,
} from '@devchain/shared';
import type { ProjectPoolSettings, ProjectSettings } from './settings.constants';

export {
  DEFAULT_TERMINAL_SCROLLBACK,
  MIN_TERMINAL_SCROLLBACK,
  MAX_TERMINAL_SCROLLBACK,
  DEFAULT_TERMINAL_SEED_MAX_BYTES,
  MIN_TERMINAL_SEED_MAX_BYTES,
  MAX_TERMINAL_SEED_MAX_BYTES,
  DEFAULT_TERMINAL_INPUT_MODE,
  DEFAULT_TERMINAL_SUPPRESS_CTRL_C_WITH_SELECTION,
  DEFAULT_MESSAGE_POOL_ENABLED,
  DEFAULT_MESSAGE_POOL_DELAY_MS,
  MIN_MESSAGE_POOL_DELAY_MS,
  MAX_MESSAGE_POOL_DELAY_MS,
  DEFAULT_MESSAGE_POOL_MAX_WAIT_MS,
  MIN_MESSAGE_POOL_MAX_WAIT_MS,
  MAX_MESSAGE_POOL_MAX_WAIT_MS,
  DEFAULT_MESSAGE_POOL_MAX_MESSAGES,
  MIN_MESSAGE_POOL_MAX_MESSAGES,
  MAX_MESSAGE_POOL_MAX_MESSAGES,
  DEFAULT_MESSAGE_POOL_SEPARATOR,
  DEFAULT_SKILLS_SYNC_ON_STARTUP,
  DEFAULT_MESSAGING_FOLLOW_NOTE,
} from './settings.constants';
export type { ProjectPoolSettings, ProjectSettings } from './settings.constants';

const logger = createLogger('SettingsService');

@Injectable()
export class SettingsService {
  private readonly presetDelegate: PresetSettingsDelegate;
  private readonly coreDelegate: CoreSettingsDelegate;
  private readonly messagePoolDelegate: MessagePoolSettingsDelegate;
  private readonly registryDelegate: RegistrySettingsDelegate;
  private readonly skillsDelegate: SkillsSettingsDelegate;
  private readonly providerCliDelegate: ProviderCliSettingsDelegate;
  private readonly githubStarDelegate: GithubStarSettingsDelegate;
  private readonly routineAnswers: OperatorRoutineAnswersDelegate;
  private readonly operatorMcpDelegate: OperatorMcpSettingsDelegate;
  private readonly operatorPublicDelegate: OperatorPublicSettingsDelegate;
  private readonly operatorVmBindings: OperatorVmBindingsDelegate;

  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    private readonly eventEmitter: EventEmitter2,
    @Optional() gate?: ProjectWriteGate,
    @Optional() events?: EventsService,
  ) {
    const sqlite = getRawSqliteClient(this.db);
    this.coreDelegate = new CoreSettingsDelegate({ sqlite, eventEmitter, gate, events });
    this.presetDelegate = new PresetSettingsDelegate({ sqlite, gate });
    this.skillsDelegate = new SkillsSettingsDelegate({ sqlite });
    this.providerCliDelegate = new ProviderCliSettingsDelegate({ sqlite });
    this.githubStarDelegate = new GithubStarSettingsDelegate({ sqlite });
    this.routineAnswers = new OperatorRoutineAnswersDelegate(sqlite);
    this.operatorMcpDelegate = new OperatorMcpSettingsDelegate(sqlite, eventEmitter);
    this.operatorPublicDelegate = new OperatorPublicSettingsDelegate(sqlite, eventEmitter);
    this.operatorVmBindings = new OperatorVmBindingsDelegate(sqlite);
    this.messagePoolDelegate = new MessagePoolSettingsDelegate({
      sqlite,
      gate,
      getSettings: () => this.getSettings(),
    });
    this.registryDelegate = new RegistrySettingsDelegate({
      sqlite,
      gate,
      getSettings: () => this.getSettings(),
      updateSettings: (s) => this.updateSettings(s),
    });
    logger.info('SettingsService initialized');
  }

  // --- Core ---
  assertProjectMapsReadable(keys: readonly ProjectReplicaSettingKey[]): void {
    assertProjectMapsReadable(getRawSqliteClient(this.db), keys);
  }

  readTemplatePlanSettings(projectId: string) {
    const sqlite = getRawSqliteClient(this.db);
    const slice = (key: ProjectReplicaSettingKey) => {
      const map = readProjectMap(sqlite, key);
      return map && Object.hasOwn(map, projectId) ? map[projectId] : undefined;
    };

    return {
      presets: this.readStoredProjectPresets(projectId),
      activePreset: slice('projectActivePresets'),
      templateMetadata: slice('registryTemplates'),
      initialPrompt: slice('initialSessionPromptIds'),
      autoClean: slice('autoClean.statusIds'),
      messagePool: slice('messagePool.projects'),
      epicAssignedTemplate: this.getEpicAssignedTemplate(),
    };
  }

  getSettings(): SettingsDto {
    return this.coreDelegate.getSettings();
  }
  async updateSettings(settings: SettingsDto): Promise<SettingsDto> {
    return this.coreDelegate.updateSettings(settings);
  }
  getSetting(key: string): string | undefined {
    return this.coreDelegate.getSetting(key);
  }
  getScrollbackLines(): number {
    return this.coreDelegate.getScrollbackLines();
  }

  getTerminalSeedingMaxBytes(): number {
    return this.coreDelegate.getTerminalSeedingMaxBytes();
  }

  getActivityIdleTimeoutMs(): number {
    return this.coreDelegate.getActivityIdleTimeoutMs();
  }

  getEpicAssignedTemplate(): string {
    return this.coreDelegate.getEpicAssignedTemplate();
  }

  isOperatorRoutineAnswersEnabled(projectId: string): boolean {
    return this.routineAnswers.enabled(projectId);
  }

  getOperatorRoutineAnswers() {
    return this.routineAnswers.list();
  }

  updateOperatorRoutineAnswers(change: RoutineAnswersChange, assertHome: () => void) {
    return this.routineAnswers.update(change, assertHome);
  }

  getOperatorMcpSettings(): OperatorMcpSettings {
    return this.operatorMcpDelegate.read();
  }

  updateOperatorMcpSettings(
    mutate: (current: OperatorMcpSettings) => OperatorMcpSettings,
  ): Promise<OperatorMcpSettings> {
    return this.operatorMcpDelegate.update(mutate);
  }

  getOperatorPermissionHead(identity: OperatorPermissionIdentity) {
    return this.operatorMcpDelegate.permissionHead(identity);
  }

  saveOperatorPermissionHead(identity: OperatorPermissionIdentity, head: OperatorPermissionHead) {
    return this.operatorMcpDelegate.savePermissionHead(identity, head);
  }

  getOperatorVersionSalt(): string | undefined {
    return this.operatorMcpDelegate.readVersionSalt();
  }

  saveOperatorVersionSalt(salt: string): Promise<void> {
    return this.operatorMcpDelegate.saveVersionSalt(salt);
  }

  getOperatorReplayCutoff(): number {
    return this.operatorMcpDelegate.readReplayCutoff();
  }

  raiseOperatorReplayCutoff(ts: number): Promise<void> {
    return this.operatorMcpDelegate.raiseReplayCutoff(ts);
  }

  readOperatorVmDirectory(getVms: () => OperatorVmDirectory['vms']): Promise<OperatorVmDirectory> {
    return this.operatorMcpDelegate.readVmDirectory(getVms);
  }

  getHostOperatorPublicSettings(): HostOperatorPublicSettingsSnapshot | null {
    return this.operatorPublicDelegate.read();
  }

  getHostOperatorPermission(): OperatorVmPermission | null {
    return this.operatorPublicDelegate.readPermission();
  }

  getHostOperatorProgress(): OperatorVmProgress | null {
    return this.operatorPublicDelegate.readProgress();
  }

  updateHostOperatorPublicSettings(
    mutate: (
      current: HostOperatorPublicSettingsSnapshot | null,
    ) => HostOperatorPublicSettingsSnapshot | null,
    progress?: OperatorVmProgress | null,
    permission?: OperatorVmPermission | null,
  ): Promise<HostOperatorPublicSettingsSnapshot | null> {
    return this.operatorPublicDelegate.update(mutate, progress, permission);
  }

  getOperatorVmBindings(): Record<string, OperatorVmBinding> {
    return this.operatorVmBindings.read();
  }

  updateOperatorVmBinding(
    remoteId: string,
    mutate: (current: OperatorVmBinding | null) => OperatorVmBinding | null,
  ): Promise<boolean> {
    return this.operatorVmBindings.updateQueued(remoteId, mutate);
  }

  // --- Messaging ---
  getFollowNoteEnabled(): boolean {
    return this.coreDelegate.getFollowNoteEnabled();
  }

  // --- Provider usage ---
  getProviderUsageConfig(): ProviderUsageSettings {
    return this.coreDelegate.getProviderUsageConfig();
  }

  // --- Skills ---
  getSkillsSyncOnStartup(): boolean {
    return this.skillsDelegate.getSkillsSyncOnStartup();
  }
  getSkillsCompletedSyncs(): Record<string, CompletedSkillSync> {
    return this.skillsDelegate.getSkillsCompletedSyncs();
  }
  setSkillCompletedSync(sourceName: string, entry: CompletedSkillSync): void {
    this.skillsDelegate.setSkillCompletedSync(sourceName, entry);
  }
  getSkillSourcesEnabled(): Record<string, boolean> {
    return this.skillsDelegate.getSkillSourcesEnabled();
  }
  getStoredSkillSourcesEnabled(): Record<string, boolean> {
    return this.skillsDelegate.getStoredSkillSourcesEnabled();
  }
  getHomePushedSkillSources(): HomePushedSkillSource[] {
    return this.skillsDelegate.getHomePushedSkillSources();
  }
  setHomePushedSkillSources(sources: HomePushedSkillSource[]): void {
    this.skillsDelegate.setHomePushedSkillSources(sources);
  }
  mergeSkillSourcesEnabled(homeEffective: Record<string, boolean>): Record<string, boolean> {
    return this.skillsDelegate.mergeSkillSourcesEnabled(homeEffective);
  }
  async setSkillSourceEnabled(sourceName: string, enabled: boolean): Promise<void> {
    return this.skillsDelegate.setSkillSourceEnabled(sourceName, enabled);
  }

  // --- Provider CLI versions (raw settings row; not part of PUT /api/settings) ---
  getProviderCliVersions(): ProviderCliVersionSettingsMap {
    return this.providerCliDelegate.getProviderCliVersions();
  }
  setProviderCliVersion(provider: string, entry: ProviderCliVersionEntry): ProviderCliVersionEntry {
    return this.providerCliDelegate.setProviderCliVersion(provider, entry);
  }

  // --- GitHub star prompt (raw settings row; not part of PUT /api/settings) ---
  getGithubStarState(): GithubStarState {
    return this.githubStarDelegate.getGithubStarState();
  }
  updateGithubStarState(
    mutate: (state: GithubStarState) => GithubStarState,
  ): Promise<GithubStarState> {
    return this.githubStarDelegate.updateGithubStarState(mutate);
  }

  // --- Auto-clean ---
  getAutoCleanStatusIds(projectId: string): string[] {
    return this.coreDelegate.getAutoCleanStatusIds(projectId);
  }
  setAutoCleanStatusIds(projectId: string, statusIds: string[]): Promise<void> {
    return this.setProjectSettings(projectId, { autoCleanStatusIds: statusIds });
  }

  // --- Message pool ---
  getMessagePoolConfig(): Required<Omit<MessagePoolSettingsDto, 'projects'>> {
    return this.messagePoolDelegate.getMessagePoolConfig();
  }
  getMessagePoolConfigForProject(
    projectId: string,
  ): Required<Omit<MessagePoolSettingsDto, 'projects'>> {
    return this.messagePoolDelegate.getMessagePoolConfigForProject(projectId);
  }
  getProjectPoolSettings(projectId: string): ProjectPoolSettings | undefined {
    return this.messagePoolDelegate.getProjectPoolSettings(projectId);
  }
  async setProjectPoolSettings(
    projectId: string,
    poolSettings: ProjectPoolSettings | null,
  ): Promise<void> {
    return this.messagePoolDelegate.setProjectPoolSettings(projectId, poolSettings);
  }

  // --- Project settings (composite) ---
  async setProjectSettings(projectId: string, ps: ProjectSettings): Promise<void> {
    return this.coreDelegate.setProjectSettings(projectId, ps);
  }
  setProjectSettingsInTransaction(projectId: string, ps: ProjectSettings): void {
    this.coreDelegate.setProjectSettingsInTransaction(projectId, ps);
  }

  // --- Registry ---
  getRegistryConfig(): Required<RegistryConfigDto> {
    return this.registryDelegate.getRegistryConfig();
  }
  async setRegistryConfig(config: Partial<RegistryConfigDto>): Promise<void> {
    return this.registryDelegate.setRegistryConfig(config);
  }
  getProjectTemplateMetadata(projectId: string): RegistryTemplateMetadataDto | null {
    return this.registryDelegate.getProjectTemplateMetadata(projectId);
  }
  async setProjectTemplateMetadata(
    projectId: string,
    metadata: RegistryTemplateMetadataDto,
  ): Promise<void> {
    return this.registryDelegate.setProjectTemplateMetadata(projectId, metadata);
  }
  setProjectTemplateMetadataInTransaction(
    projectId: string,
    metadata: RegistryTemplateMetadataDto,
  ): void {
    this.registryDelegate.setProjectTemplateMetadataInTransaction(projectId, metadata);
  }
  async clearProjectTemplateMetadata(projectId: string): Promise<void> {
    return this.registryDelegate.clearProjectTemplateMetadata(projectId);
  }
  clearProjectTemplateMetadataInTransaction(projectId: string): void {
    this.registryDelegate.clearProjectTemplateMetadataInTransaction(projectId);
  }
  getAllTrackedProjects(): Array<{ projectId: string; metadata: RegistryTemplateMetadataDto }> {
    return this.registryDelegate.getAllTrackedProjects();
  }
  getAllProjectTemplateMetadataMap(): Map<string, RegistryTemplateMetadataDto> {
    return this.registryDelegate.getAllProjectTemplateMetadataMap();
  }
  async updateLastUpdateCheck(projectId: string): Promise<void> {
    return this.registryDelegate.updateLastUpdateCheck(projectId);
  }

  // --- Presets ---
  getProjectPresets(projectId: string): TemplatePresetDto[] {
    return this.presetDelegate.getProjectPresets(projectId);
  }
  /** Returns undefined when the stored presets map or project list is unreadable. */
  readProjectPresets(projectId: string) {
    return this.presetDelegate.readProjectPresets(projectId);
  }
  /** Strict snapshot read. Undefined means there is no stored list for the project. */
  readStoredProjectPresets(projectId: string): unknown[] | undefined {
    return this.presetDelegate.readStoredProjectPresets(projectId);
  }
  async restoreStoredProjectPresets(
    projectId: string,
    stored: unknown[] | undefined,
  ): Promise<void> {
    return this.presetDelegate.restoreStoredProjectPresets(projectId, stored);
  }
  restoreStoredProjectPresetsInTransaction(projectId: string, stored: unknown[] | undefined): void {
    this.presetDelegate.restoreStoredProjectPresetsInTransaction(projectId, stored);
  }
  async setProjectPresets(projectId: string, presets: unknown[]): Promise<void> {
    return this.presetDelegate.setProjectPresets(projectId, presets);
  }
  setProjectPresetsInTransaction(projectId: string, presets: unknown[]): void {
    this.presetDelegate.setProjectPresetsInTransaction(projectId, presets);
  }
  async mergeProjectTemplatePresets(
    projectId: string,
    presets: readonly unknown[],
    agentNames: readonly string[],
    teamNames?: readonly string[],
  ): Promise<void> {
    return this.presetDelegate.mergeProjectTemplatePresets(
      projectId,
      presets,
      agentNames,
      teamNames,
    );
  }
  mergeProjectTemplatePresetsInTransaction(
    projectId: string,
    presets: readonly unknown[],
    agentNames: readonly string[],
    teamNames?: readonly string[],
  ): void {
    this.presetDelegate.mergeProjectTemplatePresetsInTransaction(
      projectId,
      presets,
      agentNames,
      teamNames,
    );
  }
  async clearProjectPresets(projectId: string): Promise<void> {
    return this.presetDelegate.clearProjectPresets(projectId);
  }
  clearProjectPresetsInTransaction(projectId: string): void {
    this.presetDelegate.clearProjectPresetsInTransaction(projectId);
  }
  async createProjectPreset(projectId: string, preset: unknown): Promise<TemplatePresetDto> {
    return this.presetDelegate.createProjectPreset(projectId, preset);
  }
  async updateProjectPreset(
    projectId: string,
    presetName: string,
    updates: unknown,
  ): Promise<void> {
    return this.presetDelegate.updateProjectPreset(projectId, presetName, updates);
  }
  async deleteProjectPreset(projectId: string, presetName: string): Promise<void> {
    return this.presetDelegate.deleteProjectPreset(projectId, presetName);
  }
  getProjectActivePreset(projectId: string): string | null {
    return this.presetDelegate.getProjectActivePreset(projectId);
  }
  async setProjectActivePreset(projectId: string, presetName: string | null): Promise<void> {
    return this.presetDelegate.setProjectActivePreset(projectId, presetName);
  }
  setProjectActivePresetInTransaction(projectId: string, presetName: string | null): void {
    this.presetDelegate.setProjectActivePresetInTransaction(projectId, presetName);
  }
}
