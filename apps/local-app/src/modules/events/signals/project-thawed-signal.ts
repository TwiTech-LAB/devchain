/**
 * In-process signal: the freeze of a project was cleared on this instance.
 * The project can still be remote-owned, so listeners check write admission.
 */
export const PROJECT_THAWED_SIGNAL = 'project.thawed';

export interface ProjectThawedSignal {
  projectId: string;
}
