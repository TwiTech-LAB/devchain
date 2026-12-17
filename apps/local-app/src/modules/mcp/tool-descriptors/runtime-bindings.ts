import { sessionBindings } from './session.bindings';
import { promptBindings } from './prompt.bindings';
import { skillBindings } from './skill.bindings';
import { agentBindings } from './agent.bindings';
import { epicBindings } from './epic.bindings';
import { recordBindings } from './record.bindings';
import { questionBindings } from './question.bindings';
import { chatBindings } from './chat.bindings';
import { projectBindings } from './project.bindings';
import { teamBindings } from './team.bindings';
import { reviewBindings } from './review.bindings';
import { worktreeBindings } from './worktree.bindings';
import { vaultBindings } from './vault.bindings';
import { externalTaskBindings } from './external-task.bindings';

export const allBindingGroups = Object.freeze([
  sessionBindings,
  promptBindings,
  skillBindings,
  agentBindings,
  epicBindings,
  recordBindings,
  chatBindings,
  questionBindings,
  projectBindings,
  teamBindings,
  reviewBindings,
  worktreeBindings,
  vaultBindings,
  externalTaskBindings,
]);

export const allBindingDefinitions = Object.freeze(allBindingGroups.flat());
