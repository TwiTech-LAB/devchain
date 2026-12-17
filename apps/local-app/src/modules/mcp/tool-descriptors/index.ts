import type { ToolMetadataEntry } from './types';

import { sessionMetadata } from './session.metadata';
import { promptMetadata } from './prompt.metadata';
import { skillMetadata } from './skill.metadata';
import { agentMetadata } from './agent.metadata';
import { epicMetadata } from './epic.metadata';
import { recordMetadata } from './record.metadata';
import { questionMetadata } from './question.metadata';
import { chatMetadata } from './chat.metadata';
import { teamMetadata } from './team.metadata';
import { reviewMetadata } from './review.metadata';
import { projectMetadata } from './project.metadata';
import { worktreeMetadata } from './worktree.metadata';
import { vaultMetadata } from './vault.metadata';
import { externalTaskMetadata } from './external-task.metadata';

export const allMetadata: ToolMetadataEntry[] = [
  ...sessionMetadata,
  ...promptMetadata,
  ...skillMetadata,
  ...agentMetadata,
  ...epicMetadata,
  ...recordMetadata,
  ...chatMetadata,
  ...questionMetadata,
  ...projectMetadata,
  ...teamMetadata,
  ...reviewMetadata,
  ...worktreeMetadata,
  ...vaultMetadata,
  ...externalTaskMetadata,
];

export type { ToolMetadataEntry } from './types';
