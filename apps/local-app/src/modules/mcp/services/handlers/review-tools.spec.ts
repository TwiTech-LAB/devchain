import {
  handleListReviews,
  handleGetReview,
  handleGetReviewComments,
  handleReplyComment,
  handleResolveComment,
  handleApplySuggestion,
} from './review-tools';
import type { ReviewToolContext } from './review-context';
import type {
  AgentSessionContext,
  ApplySuggestionResponse,
  GetReviewCommentsResponse,
  GetReviewResponse,
  GuestSessionContext,
  ListReviewsResponse,
  McpResponse,
} from '../../dtos/mcp.dto';
import { Test } from '@nestjs/testing';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { STORAGE_SERVICE } from '../../../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../../../storage/write-gate/project-write-gate';
import { createProjectWriteGateStub } from '../../../storage/write-gate/testing/project-write-gate.stub';
import { ReviewsService } from '../../../reviews/services/reviews.service';
import {
  ReviewSuggestionApplier,
  SuggestionApplicationError,
} from '../../../reviews/services/review-suggestion-applier.service';

/** `McpResponse.data` is `unknown` by design; tests state the payload they expect. */
function dataOf<T>(result: McpResponse): T {
  return result.data as T;
}

jest.mock('../../../../common/logging/logger', () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

import { NotFoundError } from '../../../../common/errors/error-types';

const PROJECT_ID = '00000000-0000-0000-0000-000000000001';
const REVIEW_ID = '00000000-0000-0000-0000-000000000002';
const COMMENT_ID = '00000000-0000-0000-0000-000000000003';
const AGENT_ID = '00000000-0000-0000-0000-000000000004';
const AGENT_NAME = 'Agent-A';
const SESSION_ID = '00000000-0000-0000-0000-000000000005';
const EPIC_ID = '00000000-0000-0000-0000-000000000006';

function makeAgentCtx(trackId: string | null = null): AgentSessionContext {
  return {
    type: 'agent',
    session: {
      id: SESSION_ID,
      agentId: AGENT_ID,
      status: 'active',
      startedAt: '2024-01-01T00:00:00Z',
    },
    agent: { id: AGENT_ID, name: AGENT_NAME, projectId: PROJECT_ID, trackId },
    project: { id: PROJECT_ID, name: 'Test Project', rootPath: '/tmp/test-project' },
  };
}

function makeGuestCtx(): GuestSessionContext {
  return {
    type: 'guest',
    guest: {
      id: '00000000-0000-0000-0000-000000000006',
      name: 'Guest-A',
      projectId: PROJECT_ID,
      tmuxSessionId: 'tmux-001',
    },
    project: { id: PROJECT_ID, name: 'Test Project', rootPath: '/tmp/test-project' },
  };
}

function makeReview(overrides: Record<string, unknown> = {}) {
  return {
    id: REVIEW_ID,
    projectId: PROJECT_ID,
    trackId: null,
    title: 'Test Review',
    description: 'A test review',
    status: 'open',
    baseRef: 'main',
    headRef: 'feature',
    baseSha: 'abc123',
    headSha: 'def456',
    epicId: null,
    createdBy: 'Agent-A',
    createdByAgentId: AGENT_ID,
    version: 1,
    commentCount: 0,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    changedFiles: [],
    ...overrides,
  };
}

function makeComment(overrides: Record<string, unknown> = {}) {
  return {
    id: COMMENT_ID,
    reviewId: REVIEW_ID,
    filePath: 'src/index.ts',
    lineStart: 10,
    lineEnd: 15,
    side: 'right',
    content: 'Please fix this',
    commentType: 'comment',
    status: 'open',
    authorType: 'agent',
    authorAgentId: AGENT_ID,
    parentId: null,
    version: 1,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeCtx(
  sessionCtx: AgentSessionContext | GuestSessionContext | null = null,
): ReviewToolContext {
  return {
    storage: {
      getTrack: jest.fn().mockResolvedValue({ id: 'alpha', name: 'Alpha' }),
      getAgent: jest.fn().mockImplementation(async (id: string) => {
        if (id === AGENT_ID) return { id: AGENT_ID, name: AGENT_NAME, projectId: PROJECT_ID };
        throw new NotFoundError('Agent', id);
      }),
      getReview: jest.fn().mockResolvedValue(makeReview()),
      getReviewComment: jest.fn().mockResolvedValue(makeComment()),
    } as never,
    reviewsService: {
      listReviews: jest.fn().mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 }),
      getReview: jest.fn().mockResolvedValue(makeReview()),
      listComments: jest.fn().mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 }),
      createComment: jest.fn().mockResolvedValue(makeComment()),
      resolveComment: jest.fn().mockResolvedValue(makeComment({ status: 'resolved' })),
    } as never,
    reviewSuggestionApplier: {
      apply: jest.fn().mockResolvedValue({
        updatedComment: makeComment({ status: 'resolved' }),
        filePath: 'src/index.ts',
        suggestedCode: 'const x = 1;',
        lineStart: 1,
        lineEnd: 1,
      }),
    } as never,
    resolveSessionContext: jest.fn().mockResolvedValue({
      success: true,
      data: sessionCtx ?? makeAgentCtx(),
    }),
  };
}

describe('review-tools handlers', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('handleListReviews', () => {
    it('returns reviews list on success', async () => {
      const ctx = makeCtx();
      const review = makeReview();
      (ctx.reviewsService.listReviews as jest.Mock).mockResolvedValue({
        items: [review, makeReview({ id: 'second', trackId: 'alpha' })],
        total: 2,
        limit: 100,
        offset: 0,
      });

      const result = await handleListReviews(ctx, { sessionId: SESSION_ID });
      expect(result.success).toBe(true);
      expect(dataOf<ListReviewsResponse>(result).reviews).toMatchObject([
        { trackId: null, trackName: null },
        { trackId: 'alpha', trackName: 'Alpha' },
      ]);
      expect(dataOf<ListReviewsResponse>(result).reviews[0].id).toBe(REVIEW_ID);
      expect(dataOf<ListReviewsResponse>(result).total).toBe(2);
    });

    it('passes status, epic, and pagination params to service', async () => {
      const ctx = makeCtx();
      await handleListReviews(ctx, {
        sessionId: SESSION_ID,
        status: 'pending',
        epicId: EPIC_ID,
        limit: 50,
        offset: 10,
      });
      expect(ctx.reviewsService.listReviews).toHaveBeenCalledWith(PROJECT_ID, {
        status: 'pending',
        limit: 50,
        offset: 10,
        epicId: EPIC_ID,
      });
    });
  });

  describe('handleGetReview', () => {
    it('returns error when review not found', async () => {
      const ctx = makeCtx();
      (ctx.reviewsService.getReview as jest.Mock).mockRejectedValue(
        new NotFoundError('Review', REVIEW_ID),
      );

      const result = await handleGetReview(ctx, { sessionId: SESSION_ID, reviewId: REVIEW_ID });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('REVIEW_NOT_FOUND');
    });

    it('returns error when review belongs to different project', async () => {
      const ctx = makeCtx();
      (ctx.reviewsService.getReview as jest.Mock).mockResolvedValue(
        makeReview({ projectId: 'other-project' }),
      );

      const result = await handleGetReview(ctx, { sessionId: SESSION_ID, reviewId: REVIEW_ID });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('REVIEW_NOT_FOUND');
      expect(result.error?.message).toContain('does not belong to this project');
    });

    it.each([
      [null, null],
      ['alpha', 'Alpha'],
    ])(
      'returns review with comments and changed files for track %s',
      async (trackId, trackName) => {
        const ctx = makeCtx();
        (ctx.reviewsService.getReview as jest.Mock).mockResolvedValue(
          makeReview({
            trackId,
            changedFiles: [{ path: 'src/a.ts', status: 'modified', additions: 5, deletions: 2 }],
          }),
        );
        (ctx.reviewsService.listComments as jest.Mock).mockResolvedValue({
          items: [makeComment()],
          total: 1,
          limit: 500,
          offset: 0,
        });

        const result = await handleGetReview(ctx, { sessionId: SESSION_ID, reviewId: REVIEW_ID });
        expect(result.success).toBe(true);
        expect(dataOf<GetReviewResponse>(result).review).toMatchObject({ trackId, trackName });
        expect(dataOf<GetReviewResponse>(result).changedFiles).toHaveLength(1);
        expect(dataOf<GetReviewResponse>(result).comments).toHaveLength(1);
        expect(dataOf<GetReviewResponse>(result).comments[0].authorAgentName).toBe(AGENT_NAME);
      },
    );

    it('gracefully handles agent name resolution failure', async () => {
      const ctx = makeCtx();
      (ctx.storage.getAgent as jest.Mock).mockRejectedValue(new Error('not found'));
      (ctx.reviewsService.listComments as jest.Mock).mockResolvedValue({
        items: [makeComment({ authorAgentId: 'unknown-agent' })],
        total: 1,
        limit: 500,
        offset: 0,
      });

      const result = await handleGetReview(ctx, { sessionId: SESSION_ID, reviewId: REVIEW_ID });
      expect(result.success).toBe(true);
      expect(dataOf<GetReviewResponse>(result).comments[0].authorAgentName).toBeUndefined();
    });
  });

  describe('handleGetReviewComments', () => {
    it('returns error when review belongs to different project', async () => {
      const ctx = makeCtx();
      (ctx.storage.getReview as jest.Mock).mockResolvedValue(
        makeReview({ projectId: 'other-project' }),
      );

      const result = await handleGetReviewComments(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('REVIEW_NOT_FOUND');
    });

    it('returns error when review not found', async () => {
      const ctx = makeCtx();
      (ctx.storage.getReview as jest.Mock).mockRejectedValue(
        new NotFoundError('Review', REVIEW_ID),
      );

      const result = await handleGetReviewComments(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('REVIEW_NOT_FOUND');
    });

    it('returns comments with agent names resolved', async () => {
      const ctx = makeCtx();
      (ctx.reviewsService.listComments as jest.Mock).mockResolvedValue({
        items: [makeComment()],
        total: 1,
        limit: 100,
        offset: 0,
      });

      const result = await handleGetReviewComments(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
      });
      expect(result.success).toBe(true);
      expect(dataOf<GetReviewCommentsResponse>(result).comments).toHaveLength(1);
      expect(dataOf<GetReviewCommentsResponse>(result).comments[0].authorAgentName).toBe(
        AGENT_NAME,
      );
    });
  });

  describe('handleReplyComment', () => {
    it('creates comment with agent actor context', async () => {
      const ctx = makeCtx();
      const result = await handleReplyComment(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
        parentCommentId: COMMENT_ID,
        content: 'Agreed, will fix',
      });
      expect(result.success).toBe(true);
      expect(ctx.reviewsService.createComment).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({
          parentId: COMMENT_ID,
          content: 'Agreed, will fix',
          authorType: 'agent',
          authorAgentId: AGENT_ID,
        }),
      );
    });

    it('creates comment with guest actor context', async () => {
      const guestCtx = makeGuestCtx();
      const ctx = makeCtx(guestCtx);
      const result = await handleReplyComment(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
        content: 'Guest feedback',
      });
      expect(result.success).toBe(true);
      expect(ctx.reviewsService.createComment).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({
          authorAgentId: '00000000-0000-0000-0000-000000000006',
        }),
      );
    });

    it('returns error when review belongs to different project', async () => {
      const ctx = makeCtx();
      (ctx.storage.getReview as jest.Mock).mockResolvedValue(
        makeReview({ projectId: 'other-project' }),
      );

      const result = await handleReplyComment(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
        content: 'test',
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('REVIEW_NOT_FOUND');
    });

    it('defaults commentType to comment', async () => {
      const ctx = makeCtx();
      await handleReplyComment(ctx, {
        sessionId: SESSION_ID,
        reviewId: REVIEW_ID,
        content: 'test',
      });
      expect(ctx.reviewsService.createComment).toHaveBeenCalledWith(
        REVIEW_ID,
        expect.objectContaining({ commentType: 'comment' }),
      );
    });
  });

  describe('handleResolveComment', () => {
    it('resolves comment with resolution and version', async () => {
      const ctx = makeCtx();
      const result = await handleResolveComment(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        resolution: 'resolved',
        version: 1,
      });
      expect(result.success).toBe(true);
      expect(ctx.reviewsService.resolveComment).toHaveBeenCalledWith(
        REVIEW_ID,
        COMMENT_ID,
        'resolved',
        1,
      );
    });

    it('returns error when comment not found', async () => {
      const ctx = makeCtx();
      (ctx.storage.getReviewComment as jest.Mock).mockRejectedValue(
        new NotFoundError('Comment', COMMENT_ID),
      );

      const result = await handleResolveComment(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        resolution: 'resolved',
        version: 1,
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('COMMENT_NOT_FOUND');
    });

    it('returns error when comment belongs to different project', async () => {
      const ctx = makeCtx();
      (ctx.storage.getReview as jest.Mock).mockResolvedValue(
        makeReview({ projectId: 'other-project' }),
      );

      const result = await handleResolveComment(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        resolution: 'resolved',
        version: 1,
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('COMMENT_NOT_FOUND');
    });

    it('returns minimal resolved comment metadata on success', async () => {
      const ctx = makeCtx();
      const result = await handleResolveComment(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        resolution: 'resolved',
        version: 1,
      });
      expect(result.success).toBe(true);
      expect(result.data).toEqual({ id: COMMENT_ID, version: 1, status: 'resolved' });
    });
  });

  describe('handleApplySuggestion', () => {
    // Real files expose a write to the wrong working folder even when the response looks correct.
    it.each([
      { caller: 'alpha', trackId: 'alpha', scope: null },
      { caller: 'Main', trackId: null, scope: null },
      { caller: 'Main', trackId: 'alpha', scope: 'Alpha' },
      { caller: 'guest', trackId: 'alpha', scope: 'Alpha' },
      { caller: 'beta', trackId: 'alpha', scope: 'Alpha' },
      { caller: 'beta', trackId: null, scope: 'Main' },
    ])('$caller applying a suggestion for track $trackId', async ({ caller, trackId, scope }) => {
      const root = await mkdtemp(join(tmpdir(), 'review-'));
      try {
        const main = join(root, 'main');
        const checkout = join(root, 'checkout');
        for (const dir of [main, checkout]) {
          await mkdir(dir);
          await writeFile(join(dir, 'file.ts'), 'original');
        }
        const session =
          caller === 'guest' ? makeGuestCtx() : makeAgentCtx(caller === 'Main' ? null : caller);
        const onTrack = session.type === 'agent' && session.agent?.trackId;
        session.project!.rootPath = onTrack ? checkout : main;
        const ctx = makeCtx(session);
        (ctx.storage.getReview as jest.Mock).mockResolvedValue(makeReview({ trackId }));
        (ctx.storage.getReviewComment as jest.Mock).mockResolvedValue(
          makeComment({
            filePath: 'file.ts',
            lineStart: 1,
            lineEnd: 1,
            content: '```suggestion\nchanged\n```',
          }),
        );
        const module = await Test.createTestingModule({
          providers: [
            ReviewSuggestionApplier,
            { provide: STORAGE_SERVICE, useValue: ctx.storage },
            { provide: ReviewsService, useValue: ctx.reviewsService },
            { provide: ProjectWriteGate, useValue: createProjectWriteGateStub() },
          ],
        }).compile();
        ctx.reviewSuggestionApplier = module.get(ReviewSuggestionApplier);
        const result = await handleApplySuggestion(ctx, {
          sessionId: SESSION_ID,
          commentId: COMMENT_ID,
          version: 1,
        });
        if (scope) {
          expect(result.error).toMatchObject({
            code: 'REVIEW_NOT_IN_SCOPE',
            message: expect.stringContaining(scope),
          });
        } else {
          expect(result.success).toBe(true);
        }
        expect(await readFile(join(main, 'file.ts'), 'utf8')).toBe(
          !scope && !onTrack ? 'changed' : 'original',
        );
        expect(await readFile(join(checkout, 'file.ts'), 'utf8')).toBe(
          !scope && onTrack ? 'changed' : 'original',
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('returns success with applied response on happy path', async () => {
      const ctx = makeCtx();

      const result = await handleApplySuggestion(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        version: 1,
      });
      expect(result.success).toBe(true);
      expect(dataOf<ApplySuggestionResponse>(result).applied.filePath).toBe('src/index.ts');
      expect(dataOf<ApplySuggestionResponse>(result).applied).toEqual({
        filePath: 'src/index.ts',
        lineStart: 1,
        lineEnd: 1,
      });
      expect(dataOf<ApplySuggestionResponse>(result).commentId).toBe(COMMENT_ID);
      expect(dataOf<ApplySuggestionResponse>(result).version).toBe(1);
    });

    it.each([
      [
        new SuggestionApplicationError('INVALID_SUGGESTION', 'Comment does not have file path'),
        'INVALID_SUGGESTION',
        undefined,
      ],
      [
        new SuggestionApplicationError('NO_SUGGESTION', 'No suggestion block'),
        'NO_SUGGESTION',
        undefined,
      ],
      [
        new SuggestionApplicationError('PATH_TRAVERSAL_BLOCKED', 'Path traversal', {
          reason: 'path_traversal',
        }),
        'PATH_TRAVERSAL_BLOCKED',
        { reason: 'path_traversal' },
      ],
      [
        new SuggestionApplicationError('SYMLINK_ESCAPE_BLOCKED', 'Symlink escape'),
        'SYMLINK_ESCAPE_BLOCKED',
        undefined,
      ],
      [
        new SuggestionApplicationError('INVALID_LINE_BOUNDS', 'Line start exceeds file length'),
        'INVALID_LINE_BOUNDS',
        undefined,
      ],
      [Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), 'FILE_NOT_FOUND', undefined],
      [
        new SuggestionApplicationError(
          'COMMENT_NOT_IN_PROJECT',
          'Comment does not belong to this project',
        ),
        'COMMENT_NOT_IN_PROJECT',
        undefined,
      ],
      [new NotFoundError('Comment', COMMENT_ID), 'COMMENT_NOT_FOUND', undefined],
    ])('maps applier error to %s', async (error, code, data) => {
      const ctx = makeCtx();
      (ctx.reviewSuggestionApplier.apply as jest.Mock).mockRejectedValue(error);
      const result = await handleApplySuggestion(ctx, {
        sessionId: SESSION_ID,
        commentId: COMMENT_ID,
        version: 1,
      });
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe(code);
      expect(result.error?.data).toEqual(data);
    });
  });
});
