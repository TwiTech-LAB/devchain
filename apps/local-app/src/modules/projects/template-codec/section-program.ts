import type { SettingsService } from '../../settings/services/settings.service';
import type { TransactionalStorage } from '../../storage/interfaces/storage.interface';
import type { SnapshotPromptWriter } from '../../storage/interfaces/snapshot-prompt-writer.interface';
import type { ScheduledEpic } from '../../storage/models/domain.models';
import type { TeamsService } from '../../teams/services/teams.service';
import type { WatchersService } from '../../watchers/services/watchers.service';
import type { ImportContext } from './import-context';
import type {
  CodecApplyResult,
  CodecApplyRuntime,
  CodecDeclaration,
  ExportBuildContext,
  ParsedTemplatePayload,
  PipelineMode,
  TemplateSectionCodec,
} from './template-section-codec';

type ImmediateOrAsync<T> = {
  [Key in keyof T]: T[Key] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Awaited<Result> | Result
    : T[Key];
};

interface CodecProgramRuntime
  extends Pick<
    CodecApplyRuntime,
    | 'projectId'
    | 'existingStatuses'
    | 'existingEpics'
    | 'installedProviders'
    | 'applyPreservedRoster'
  > {
  readonly storage: ImmediateOrAsync<
    Pick<
      CodecApplyRuntime['storage'],
      | 'createStatus'
      | 'updateStatus'
      | 'deleteStatus'
      | 'updateEpicsStatus'
      | 'createPrompt'
      | 'createAgentProfile'
      | 'createProfileProviderConfig'
      | 'createAgent'
      | 'createSubscriber'
      | 'listEpics'
      | 'createScheduledEpic'
      | 'listAgents'
      | 'listAgentProfiles'
      | 'listProfileProviderConfigsByProfile'
      | 'setVaultFamilyAccess'
    >
  >;
  readonly snapshotPromptWriter?: ImmediateOrAsync<
    Pick<SnapshotPromptWriter, 'createPromptFromSnapshot'>
  >;
  readonly scheduleReplacement?: {
    matches: ReadonlyMap<number, ScheduledEpic>;
    update: TransactionalStorage['updateScheduledEpicInTransaction'];
  };
  readonly watchersService?: ImmediateOrAsync<NonNullable<CodecApplyRuntime['watchersService']>>;
  readonly teamsService?: ImmediateOrAsync<
    Pick<NonNullable<CodecApplyRuntime['teamsService']>, 'createTeam' | 'deleteTeamsByIds'>
  > & { listTeams: TeamsService['listTeams'] | TeamsService['listTeamsSync'] };
  readonly settings?: ImmediateOrAsync<
    Pick<
      SettingsService,
      'setProjectSettings' | 'mergeProjectTemplatePresets' | 'getAutoCleanStatusIds'
    >
  >;
  readonly atomic?: true;
}

export type CodecPlanRuntime = Pick<
  CodecApplyRuntime,
  | 'promptTransferPolicy'
  | 'statusMappings'
  | 'installedProviders'
  | 'selectedProviders'
  | 'applyPreservedRoster'
  | 'teamOverrides'
  | 'computeNextRunAt'
> & { readonly plannedAgentNames?: ReadonlySet<string> };

export interface SyncCodecRuntime
  extends Pick<
    CodecProgramRuntime,
    | 'projectId'
    | 'existingStatuses'
    | 'existingEpics'
    | 'installedProviders'
    | 'applyPreservedRoster'
  > {
  readonly storage: Pick<
    TransactionalStorage,
    | 'createStatusInTransaction'
    | 'updateStatusInTransaction'
    | 'deleteStatusInTransaction'
    | 'updateEpicsStatusInTransaction'
    | 'createPromptInTransaction'
    | 'createAgentProfileInTransaction'
    | 'createProfileProviderConfigInTransaction'
    | 'createAgentInTransaction'
    | 'createSubscriberInTransaction'
    | 'listEpicsSync'
    | 'createScheduledEpicInTransaction'
    | 'updateScheduledEpicInTransaction'
    | 'listAgentsSync'
    | 'listAgentProfilesSync'
    | 'listProfileProviderConfigsByProfileSync'
    | 'setVaultFamilyAccessInTransaction'
  >;
  readonly matchedSchedules?: ReadonlyMap<number, ScheduledEpic>;
  readonly snapshotPromptWriter?: Pick<
    SnapshotPromptWriter,
    'createPromptFromSnapshotInTransaction'
  >;
  readonly watchersService?: Pick<WatchersService, 'createWatcherInTransaction'>;
  readonly teamsService?: Pick<TeamsService, 'createTeamInTransaction' | 'listTeamsSync'>;
  readonly settings?: Pick<
    SettingsService,
    | 'setProjectSettingsInTransaction'
    | 'mergeProjectTemplatePresetsInTransaction'
    | 'getAutoCleanStatusIds'
  >;
}

export type SectionProgram<T> = Generator<unknown, T, unknown>;
export type PlannedCodecApply = (
  context: ImportContext,
  runtime: SyncSectionOperations,
) => CodecApplyResult;

export interface PlannedTemplateSectionCodec<Section = unknown>
  extends TemplateSectionCodec<Section> {
  plan(
    section: Section,
    context: ImportContext,
    mode: PipelineMode,
    runtime: CodecPlanRuntime,
  ): PlannedCodecApply;
  afterCommit(
    result: CodecApplyResult,
    runtime: Pick<CodecApplyRuntime, 'scheduledEpicsRefresh'>,
  ): void;
}

export function isPlannedTemplateCodec(
  codec: TemplateSectionCodec,
): codec is PlannedTemplateSectionCodec {
  return 'plan' in codec && typeof codec.plan === 'function';
}

/**
 * A section yields each storage call. `runSectionAsync` awaits it; `runSectionSync` passes it
 * back and refuses a thenable.
 */
export function* sectionResult<T>(value: T | PromiseLike<T>): SectionProgram<T> {
  return (yield value) as T;
}

export async function runSectionAsync<T>(program: SectionProgram<T>): Promise<T> {
  let step = program.next();
  while (!step.done) {
    let result: unknown;
    try {
      result = await step.value;
    } catch (error) {
      step = program.throw(error);
      continue;
    }
    step = program.next(result);
  }
  return step.value;
}

export function runSectionSync<T>(program: SectionProgram<T>): T {
  let step = program.next();
  while (!step.done) {
    const value = step.value;
    if (
      value &&
      (typeof value === 'object' || typeof value === 'function') &&
      'then' in value &&
      typeof value.then === 'function'
    ) {
      throw new TypeError('A synchronous template section operation returned a thenable');
    }
    step = program.next(value);
  }
  return step.value;
}

export class SyncSectionOperations implements CodecProgramRuntime {
  readonly atomic = true;
  readonly storage;
  readonly snapshotPromptWriter;
  readonly scheduleReplacement;
  readonly watchersService;
  readonly teamsService;
  readonly settings;
  readonly projectId;
  readonly existingStatuses;
  readonly existingEpics;
  readonly installedProviders;
  readonly applyPreservedRoster;

  constructor(rt: SyncCodecRuntime) {
    this.projectId = rt.projectId;
    this.existingStatuses = rt.existingStatuses;
    this.existingEpics = rt.existingEpics;
    this.installedProviders = rt.installedProviders;
    this.applyPreservedRoster = rt.applyPreservedRoster;
    const storage = rt.storage;
    this.storage = {
      createStatus: storage.createStatusInTransaction,
      updateStatus: storage.updateStatusInTransaction,
      deleteStatus: storage.deleteStatusInTransaction,
      updateEpicsStatus: storage.updateEpicsStatusInTransaction,
      createPrompt: storage.createPromptInTransaction,
      createAgentProfile: storage.createAgentProfileInTransaction,
      createProfileProviderConfig: storage.createProfileProviderConfigInTransaction,
      createAgent: storage.createAgentInTransaction,
      createSubscriber: storage.createSubscriberInTransaction,
      listEpics: storage.listEpicsSync,
      createScheduledEpic: storage.createScheduledEpicInTransaction,
      listAgents: storage.listAgentsSync,
      listAgentProfiles: storage.listAgentProfilesSync,
      listProfileProviderConfigsByProfile: storage.listProfileProviderConfigsByProfileSync,
      setVaultFamilyAccess: storage.setVaultFamilyAccessInTransaction,
    } satisfies {
      [Key in keyof CodecProgramRuntime['storage']]: (
        ...args: Parameters<CodecProgramRuntime['storage'][Key]>
      ) => Awaited<ReturnType<CodecProgramRuntime['storage'][Key]>>;
    };
    const snapshot = rt.snapshotPromptWriter;
    this.snapshotPromptWriter = snapshot && {
      createPromptFromSnapshot: snapshot.createPromptFromSnapshotInTransaction,
    };
    this.scheduleReplacement = rt.matchedSchedules && {
      matches: rt.matchedSchedules,
      update: storage.updateScheduledEpicInTransaction,
    };
    const watchers = rt.watchersService;
    this.watchersService = watchers && {
      createWatcher: watchers.createWatcherInTransaction.bind(watchers),
    };
    const teams = rt.teamsService;
    this.teamsService = teams && {
      createTeam: teams.createTeamInTransaction.bind(teams),
      listTeams: teams.listTeamsSync.bind(teams),
      deleteTeamsByIds: () => {
        throw new Error('Atomic team sections roll back through their owner');
      },
    };
    const settings = rt.settings;
    this.settings = settings && {
      setProjectSettings: settings.setProjectSettingsInTransaction.bind(settings),
      mergeProjectTemplatePresets: settings.mergeProjectTemplatePresetsInTransaction.bind(settings),
      getAutoCleanStatusIds: (projectId: string) => settings.getAutoCleanStatusIds(projectId),
    };
  }
}

export abstract class PlannedTemplateCodec<Section, Plan = Section>
  implements PlannedTemplateSectionCodec<Section>
{
  abstract readonly declaration: CodecDeclaration;
  abstract pick(payload: ParsedTemplatePayload): Section;
  abstract build(context: ExportBuildContext): unknown;
  protected abstract prepare(
    section: Section,
    context: ImportContext,
    mode: PipelineMode,
    runtime: CodecPlanRuntime,
  ): Plan;
  protected abstract write(
    plan: Plan,
    context: ImportContext,
    mode: PipelineMode,
    runtime: CodecProgramRuntime,
  ): SectionProgram<CodecApplyResult>;

  plan(
    section: Section,
    context: ImportContext,
    mode: PipelineMode,
    runtime: CodecPlanRuntime,
  ): PlannedCodecApply {
    const plan = this.prepare(section, context, mode, runtime);
    return (applyContext, applyRuntime) =>
      runSectionSync(this.write(plan, applyContext, mode, applyRuntime));
  }

  async apply(
    section: Section,
    context: ImportContext,
    mode: PipelineMode,
    runtime: CodecApplyRuntime,
  ): Promise<CodecApplyResult> {
    const plan = this.prepare(section, context, mode, runtime);
    const result = await runSectionAsync(this.write(plan, context, mode, runtime));
    this.afterCommit(result, runtime);
    return result;
  }

  afterCommit(
    _result: CodecApplyResult,
    _runtime: Pick<CodecApplyRuntime, 'scheduledEpicsRefresh'>,
  ): void {}
}

export type { CodecProgramRuntime, ImmediateOrAsync };
