import type { CreateReview } from '../../src/modules/storage/models/domain.models';

export function createReviewInput(
  projectId: string,
  overrides: Partial<CreateReview> = {},
): CreateReview {
  return {
    projectId,
    epicId: null,
    title: 'Review',
    description: null,
    status: 'draft',
    mode: 'working_tree',
    baseRef: 'HEAD',
    headRef: 'WORKING_TREE',
    baseSha: null,
    headSha: null,
    createdBy: 'user',
    createdByAgentId: null,
    ...overrides,
  };
}
