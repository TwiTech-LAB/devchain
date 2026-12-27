import { expect, type Page, type Request } from '@playwright/test';
import { test } from '../helpers/offline-page';
import {
  richDocumentFingerprint,
  type ExternalRichDocumentV1,
} from '../../src/modules/external-integrations/models/external-rich-document';

/**
 * The only layer that runs the real rich editor against the real hooks:
 * component specs mock the editor, so they cannot see a mismatch between the
 * editor's JSON and the canonical document that the save route accepts.
 *
 * Every API call is answered in the browser (`offline-page.ts`); no DevChain and no vendor is
 * reachable.
 */

const NOW = '2026-08-22T09:00:00.000Z';
const PROJECT_ID = 'test-project-1';
const EPIC_ID = 'epic-rich-1';
const TASK_ID = 'task-rich-1';
const TASK_TITLE = 'Edit rich content';
const WEB_URL = 'https://app.clickup.com/t/task-rich-1';
const TASK_API = `/api/integrations/my-work/clickup/tasks/${TASK_ID}`;
const SESSION_API = '/api/integrations/my-work/edit-sessions';

const PROJECT = {
  id: PROJECT_ID,
  workspaceId: 'ws-1',
  name: 'Synthetic Project',
  description: null,
  rootPath: '/tmp/test',
  createdAt: NOW,
  updatedAt: NOW,
};

function documentOf(...texts: string[]): ExternalRichDocumentV1 {
  return {
    version: 1,
    blocks: texts.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text, marks: [] }],
    })),
  };
}

/** Like the server, a session takes the remote content of this moment as its baseline. */
function sessionView(
  kind: 'description_edit' | 'comment_edit',
  remote: Remote,
  state = 'editable',
  revision = 0,
) {
  return {
    sessionId: `session-${kind}`,
    kind,
    provider: 'clickup',
    remoteTaskId: TASK_ID,
    remoteCommentId: kind === 'comment_edit' ? 'comment-1' : null,
    state,
    revision,
    baselineFingerprint: richDocumentFingerprint(
      kind === 'comment_edit' ? remote.comment : remote.description,
    ),
    createdAt: NOW,
    lastActivityAt: NOW,
    idleExpiresAt: NOW,
    absoluteExpiresAt: NOW,
  };
}

interface Remote {
  description: ExternalRichDocumentV1;
  comment: ExternalRichDocumentV1;
  saves: Array<{ sessionId: string; body: { document: unknown; revision: number } }>;
  /** False: a comment save lands, but the server cannot confirm it until Verify. */
  confirmComment: boolean;
  /** Text that someone else writes while the description editor is open. */
  concurrentDescription: string | null;
}

function reply(request: Request, remote: Remote): unknown {
  const { pathname } = new URL(request.url());
  const responses: Record<string, () => unknown> = {
    '/api/runtime': () => ({
      mode: 'main',
      version: 'test',
      bootId: 'boot-1',
      dockerAvailable: false,
      integrationAdmission: { allowed: true, reason: null },
    }),
    '/api/workspaces': () => [
      {
        id: 'ws-1',
        name: 'Synthetic Workspace',
        isDefault: true,
        position: 0,
        projectCount: 1,
        deviceGrantCount: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    '/api/remotes/bindings': () => ({ items: [] }),
    '/api/projects': () => ({ items: [PROJECT], total: 1 }),
    [`/api/projects/${PROJECT_ID}`]: () => PROJECT,
    [`/api/projects/${PROJECT_ID}/stats`]: () => ({ epicsCount: 1, agentsCount: 0 }),
    [`/api/epics/${EPIC_ID}`]: () => ({ id: EPIC_ID, projectId: PROJECT_ID }),
    [`/api/epics/${EPIC_ID}/external-sources`]: () => ({
      items: [
        {
          provider: 'clickup',
          remoteTaskId: TASK_ID,
          remoteKey: 'TASK-1',
          title: TASK_TITLE,
          workAreaName: 'Synthetic list',
          statusName: 'Open',
          webUrl: WEB_URL,
          linkedAt: NOW,
        },
      ],
    }),
    '/api/integrations/connections': () => ({
      items: [
        {
          provider: 'clickup',
          connected: true,
          connectionId: 'conn-1',
          generation: 1,
          updatedAt: NOW,
        },
        {
          provider: 'jira',
          connected: false,
          connectionId: null,
          generation: null,
          updatedAt: null,
        },
      ],
    }),
    [TASK_API]: () => ({
      remoteId: TASK_ID,
      remoteKey: 'TASK-1',
      title: TASK_TITLE,
      description: 'Plain description',
      descriptionTruncated: false,
      status: {
        remoteId: 'open',
        remoteStatusIds: ['open'],
        name: 'Open',
        color: null,
        category: 'active',
        position: 0,
      },
      dueAt: null,
      priority: null,
      subtasks: [],
      subtasksTruncated: false,
      taskTotalDurationMs: 0,
      webUrl: WEB_URL,
      location: { scopeKey: 'team-1', workAreaId: 'list-1', workAreaName: 'Synthetic list' },
      allowedStatuses: [],
      actions: [{ action: 'add_comment', supported: true }],
      linkState: { linked: true, epicId: EPIC_ID },
    }),
    [`${TASK_API}/rich-description`]: () => ({
      document: remote.description,
      fingerprint: richDocumentFingerprint(remote.description),
      supported: true,
      readOnlyReason: null,
      canEdit: true,
      canDeleteOwnedComments: true,
    }),
    [`${TASK_API}/comments`]: () => ({
      comments: [
        {
          remoteId: 'comment-1',
          author: { remoteId: 'me', displayName: 'Test User' },
          body: 'Plain comment',
          bodyTruncated: false,
          rich: { document: remote.comment, supported: true },
          lookupToken: 'proof-1',
          owned: true,
          createdAt: NOW,
          updatedAt: null,
        },
      ],
      nextCursor: null,
    }),
    [`${TASK_API}/edit-sessions`]: () => sessionView('description_edit', remote),
    [`${TASK_API}/comments/comment-1/edit-sessions`]: () => sessionView('comment_edit', remote),
    [`${SESSION_API}/session-description_edit/save`]: () => {
      if (remote.concurrentDescription !== null) {
        remote.description = documentOf(remote.concurrentDescription);
        remote.concurrentDescription = null;
        return {
          outcome: 'pre_dispatch_rejected',
          reason: 'diverged',
          session: sessionView('description_edit', remote, 'diverged'),
        };
      }
      const body = request.postDataJSON();
      remote.saves.push({ sessionId: 'session-description_edit', body });
      remote.description = body.document;
      return {
        outcome: 'saved',
        revision: 1,
        session: sessionView('description_edit', remote, 'editable', 1),
      };
    },
    [`${SESSION_API}/session-description_edit/reload`]: () => ({
      status: 'reloaded',
      session: sessionView('description_edit', remote, 'editable', 1),
    }),
    [`${SESSION_API}/session-comment_edit/save`]: () => {
      const body = request.postDataJSON();
      remote.saves.push({ sessionId: 'session-comment_edit', body });
      remote.comment = body.document;
      return remote.confirmComment
        ? {
            outcome: 'saved',
            revision: 1,
            session: sessionView('comment_edit', remote, 'editable', 1),
          }
        : {
            outcome: 'saved_unverified',
            session: sessionView('comment_edit', remote, 'saved_unverified'),
          };
    },
    [`${SESSION_API}/session-comment_edit/verify`]: () => ({
      session: sessionView('comment_edit', remote, 'editable', 1),
      remoteState: 'new_payload',
      reason: null,
    }),
  };
  return responses[pathname]?.();
}

async function openTask(page: Page, overrides: Partial<Remote> = {}): Promise<Remote> {
  const remote: Remote = {
    description: documentOf('Original description'),
    comment: documentOf('Original comment'),
    saves: [],
    confirmComment: true,
    concurrentDescription: null,
    ...overrides,
  };
  await page.addInitScript((projectId) => {
    window.localStorage.setItem('devchain:selectedProjectId', projectId);
  }, PROJECT_ID);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => {
      const json = reply(route.request(), remote);
      return json === undefined ? route.fallback() : route.fulfill({ json });
    },
  );
  await page.goto(`/board/clickup/linked/${EPIC_ID}`);
  await expect(page.getByRole('dialog', { name: TASK_TITLE })).toBeVisible();
  return remote;
}

async function editComment(page: Page, text: string) {
  await page.getByRole('button', { name: 'Comment actions for comment by Test User' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const surface = page.getByRole('region', { name: 'Edit comment' });
  await surface.getByRole('textbox', { name: 'Edit comment' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(text);
  return surface;
}

test('saves a typed comment as a canonical document', async ({ page }) => {
  const remote = await openTask(page);

  const surface = await editComment(page, 'Typed comment');
  await surface.getByRole('button', { name: 'Save' }).click();

  await expect(page.getByText(/Comment saved\./)).toBeVisible();
  expect(remote.saves).toEqual([
    {
      sessionId: 'session-comment_edit',
      body: { document: documentOf('Typed comment'), revision: 0 },
    },
  ]);
});

test('saves a typed description as a canonical document', async ({ page }) => {
  const remote = await openTask(page);

  const section = page.getByRole('region', { name: 'Description' });
  await section.getByRole('button', { name: 'Edit' }).click();
  const editor = section.getByRole('textbox', { name: 'Edit task description' });
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Typed line');
  await expect(editor).toContainText('Typed line');
  await section.getByRole('button', { name: 'Save' }).click();

  await expect(section.getByText(/^Saved\./)).toBeVisible();
  await expect(section.getByText('Typed line')).toBeVisible();
  expect(remote.saves).toEqual([
    {
      sessionId: 'session-description_edit',
      body: { document: documentOf('Original description', 'Typed line'), revision: 0 },
    },
  ]);
});

test('handles a key at the visible caret before the browser reports the caret', async ({
  page,
}) => {
  await openTask(page);
  const section = page.getByRole('region', { name: 'Description' });
  await section.getByRole('button', { name: 'Edit' }).click();
  const editor = section.getByRole('textbox', { name: 'Edit task description' });
  await editor.focus();

  // `selectionchange` is asynchronous, so a key in the same task always arrives before it. A busy
  // page has the same order for a person's click and Enter.
  await editor.evaluate((element) => {
    const text = element.querySelector('p')!.firstChild!;
    window.getSelection()!.collapse(text, text.textContent!.length);
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }),
    );
  });
  await page.keyboard.type('Typed line');

  await expect(editor.locator('p')).toHaveText(['Original description', 'Typed line']);
});

test('shows the new comment text after Verify proves an unconfirmed save', async ({ page }) => {
  await openTask(page, { confirmComment: false });

  const surface = await editComment(page, 'Typed comment');
  await surface.getByRole('button', { name: 'Save' }).click();
  await expect(surface.getByRole('button', { name: 'Verify' })).toBeVisible();
  await expect(surface.getByRole('button', { name: 'Retry same content' })).toHaveCount(0);
  await surface.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText(/Comment saved\./)).toBeVisible();
  await surface.getByRole('button', { name: 'Cancel' }).click();

  const history = page.getByRole('region', { name: 'Comments history' });
  await expect(history.getByText('Typed comment')).toBeVisible();
  await expect(history.getByText('Original comment')).toHaveCount(0);
});

test('Reload replaces the editor content after a remote change', async ({ page }) => {
  await openTask(page, { concurrentDescription: 'Changed by someone else' });

  const section = page.getByRole('region', { name: 'Description' });
  await section.getByRole('button', { name: 'Edit' }).click();
  const editor = section.getByRole('textbox', { name: 'Edit task description' });
  await editor.click();
  await page.keyboard.type('Mine ');
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByText(/changed at the provider/)).toBeVisible();
  await expect(editor).toContainText('Mine');

  await section.getByRole('button', { name: 'Reload remote' }).click();
  await expect(editor).toHaveText('Changed by someone else');
});

for (const kind of ['description', 'comment'] as const) {
  test(`edits the current ${kind} when it changed after the page loaded`, async ({ page }) => {
    const remote = await openTask(page);
    const history = page.getByRole('region', { name: 'Comments history' });
    const section = page.getByRole('region', { name: 'Description' });
    await expect(section.getByText('Original description')).toBeVisible();
    await expect(history.getByText('Original comment')).toBeVisible();
    remote[kind] = documentOf('Written by someone else');

    let editor;
    if (kind === 'comment') {
      await history.getByRole('button', { name: /^Comment actions/ }).click();
      await page.getByRole('menuitem', { name: 'Edit' }).click();
      editor = history.getByRole('textbox', { name: 'Edit comment' });
    } else {
      await section.getByRole('button', { name: 'Edit' }).click();
      editor = section.getByRole('textbox', { name: 'Edit task description' });
    }
    await expect(editor).toHaveText('Written by someone else');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' and me');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => remote.saves.length).toBe(1);
    expect(remote.saves[0]!.body.document).toEqual(documentOf('Written by someone else and me'));
  });
}
