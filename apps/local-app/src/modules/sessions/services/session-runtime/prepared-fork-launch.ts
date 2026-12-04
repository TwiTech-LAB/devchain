import type { ProviderAdapter } from '../../../providers/adapters/provider-adapter.interface';
import type { Agent, Project, Provider } from '../../../storage/models/domain.models';
import type { ProviderRuntimePlan } from '../provider-runtime-preparation/provider-runtime-preparation.types';

/** A child row whose provider transcript binding has committed. */
export interface PreparedForkLaunch {
  readonly sessionId: string;
  readonly tmuxSessionName: string;
  readonly startedAt: string;
  readonly agent: Agent;
  readonly project: Project;
  readonly provider: Provider;
  readonly adapter: ProviderAdapter;
  readonly plan: ProviderRuntimePlan & { readonly fork: NonNullable<ProviderRuntimePlan['fork']> };
}
