import type { JSONContent } from '@tiptap/react';
import {
  canonicalizeRichDocument,
  isSafeRichLinkHref,
  RICH_DOCUMENT_VERSION,
  type ExternalRichBlock,
  type ExternalRichDocumentV1,
  type ExternalRichHeading,
  type ExternalRichInline,
  type ExternalRichMark,
} from '@/modules/external-integrations/models/external-rich-document';

/**
 * Conversions between ExternalRichDocumentV1 and the editor's TipTap JSON.
 * Every canonical document converts to editor JSON. The reverse can be
 * refused: the editor schema also allows content that the canonical model
 * cannot hold, such as a list inside a list item or a mailto link.
 */

export type TipTapNode = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNode[];
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  text?: string;
};

function marksToTipTap(marks: ExternalRichMark[]): TipTapNode['marks'] {
  if (marks.length === 0) {
    return undefined;
  }
  return marks.map((mark) =>
    mark.type === 'link' ? { type: 'link', attrs: { href: mark.href } } : { type: mark.type },
  );
}

function inlineToTipTap(inline: ExternalRichInline[]): TipTapNode[] {
  return inline.map((run) =>
    run.type === 'hardBreak'
      ? { type: 'hardBreak' }
      : { type: 'text', text: run.text, marks: marksToTipTap(run.marks) },
  );
}

function blockToTipTap(block: ExternalRichBlock): TipTapNode {
  switch (block.type) {
    case 'paragraph':
      return { type: 'paragraph', content: inlineToTipTap(block.content) };
    case 'heading':
      return {
        type: 'heading',
        attrs: { level: block.level },
        content: inlineToTipTap(block.content),
      };
    case 'bulletList':
      return {
        type: 'bulletList',
        content: block.items.map((item) => ({
          type: 'listItem',
          content: [{ type: 'paragraph', content: inlineToTipTap(item) }],
        })),
      };
    case 'blockquote':
      return {
        type: 'blockquote',
        content: block.paragraphs.map((paragraph) => ({
          type: 'paragraph',
          content: inlineToTipTap(paragraph),
        })),
      };
  }
}

export function canonicalToTipTapJson(document: ExternalRichDocumentV1): TipTapNode {
  return {
    type: 'doc',
    content: document.blocks.map(blockToTipTap),
  };
}

export type RichDraftRefusal =
  | 'empty'
  | 'too_long'
  | 'unsupported_link'
  | 'unsupported_nesting'
  | 'unsupported_content';

export type RichConversion =
  | { ok: true; document: ExternalRichDocumentV1 }
  | { ok: false; refusal: RichDraftRefusal };

/** What the editor holds, and the document that Save may send for it. */
export interface RichDraft {
  /** Seeds a remounted editor, so refused content is never lost. */
  content: TipTapNode;
  conversion: RichConversion;
}

class RefusedContent extends Error {
  constructor(readonly refusal: RichDraftRefusal) {
    super(refusal);
  }
}

/** Blank lines and empty bullets hold nothing to keep; an unknown node never counts as blank. */
function isBlank(node: TipTapNode): boolean {
  switch (node.type) {
    case 'text':
      return (node.text ?? '').trim() === '';
    case 'paragraph':
    case 'heading':
    case 'bulletList':
    case 'listItem':
    case 'blockquote':
      return (node.content ?? []).every(isBlank);
    default:
      return false;
  }
}

function hasText(node: TipTapNode): boolean {
  return (node.text ?? '').trim() !== '' || (node.content ?? []).some(hasText);
}

function filledChildren(node: TipTapNode): TipTapNode[] {
  return (node.content ?? []).filter((child) => !isBlank(child));
}

function markToCanonical(mark: NonNullable<TipTapNode['marks']>[number]): ExternalRichMark {
  switch (mark.type) {
    case 'bold':
    case 'italic':
    case 'code':
      return { type: mark.type };
    case 'link': {
      const href = mark.attrs?.href;
      if (!isSafeRichLinkHref(href)) {
        throw new RefusedContent('unsupported_link');
      }
      return { type: 'link', href };
    }
    default:
      throw new RefusedContent('unsupported_content');
  }
}

function inlineToCanonical(node: TipTapNode): ExternalRichInline[] {
  return (node.content ?? []).map((child) => {
    if (child.type === 'hardBreak') {
      return { type: 'hardBreak' };
    }
    if (child.type === 'text' && typeof child.text === 'string') {
      return { type: 'text', text: child.text, marks: (child.marks ?? []).map(markToCanonical) };
    }
    throw new RefusedContent('unsupported_content');
  });
}

function nestedParagraphToCanonical(node: TipTapNode): ExternalRichInline[] {
  if (node.type !== 'paragraph') {
    throw new RefusedContent('unsupported_nesting');
  }
  return inlineToCanonical(node);
}

function listItemToCanonical(node: TipTapNode): ExternalRichInline[] {
  if (node.type !== 'listItem') {
    throw new RefusedContent('unsupported_content');
  }
  const [paragraph, ...rest] = filledChildren(node);
  if (paragraph === undefined || rest.length > 0) {
    throw new RefusedContent('unsupported_nesting');
  }
  return nestedParagraphToCanonical(paragraph);
}

function isHeadingLevel(level: unknown): level is ExternalRichHeading['level'] {
  return typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6;
}

function blockToCanonical(node: TipTapNode): ExternalRichBlock {
  switch (node.type) {
    case 'paragraph':
      return { type: 'paragraph', content: inlineToCanonical(node) };
    case 'heading': {
      const level = node.attrs?.level;
      if (!isHeadingLevel(level)) {
        throw new RefusedContent('unsupported_content');
      }
      return { type: 'heading', level, content: inlineToCanonical(node) };
    }
    case 'bulletList':
      return { type: 'bulletList', items: filledChildren(node).map(listItemToCanonical) };
    case 'blockquote':
      return {
        type: 'blockquote',
        paragraphs: filledChildren(node).map(nestedParagraphToCanonical),
      };
    default:
      throw new RefusedContent('unsupported_content');
  }
}

function convertEditorDocument(doc: TipTapNode): RichConversion {
  try {
    if (doc.type !== 'doc') {
      throw new RefusedContent('unsupported_content');
    }
    const blocks = filledChildren(doc).map(blockToCanonical);
    if (!hasText(doc)) {
      throw new RefusedContent('empty');
    }
    const document = canonicalizeRichDocument({ version: RICH_DOCUMENT_VERSION, blocks });
    if (document === null) {
      // Every other rule is checked above, so only the size limits remain.
      throw new RefusedContent('too_long');
    }
    return { ok: true, document };
  } catch (error) {
    if (error instanceof RefusedContent) {
      return { ok: false, refusal: error.refusal };
    }
    throw error;
  }
}

/**
 * The only way from the editor to a document that may leave the browser. The
 * result is the complete content or a refusal, never a partial document.
 */
export function richDraftFromEditor(json: JSONContent): RichDraft {
  const content = json as TipTapNode;
  return { content, conversion: convertEditorDocument(content) };
}

/** Plain text of everything in the editor, including content that Save refuses. */
export function editorPlainText(node: TipTapNode): string {
  const children = node.content ?? [];
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'heading':
      return `${'#'.repeat(Number(node.attrs?.level) || 1)} ${children.map(editorPlainText).join('')}`;
    case 'listItem':
      return `- ${children.map(editorPlainText).join('\n').replace(/\n/g, '\n  ')}`;
    case 'blockquote':
      return children.map(editorPlainText).join('\n').replace(/^/gm, '> ');
    case 'doc':
    case 'bulletList':
      return children.map(editorPlainText).join('\n');
    default:
      return children.map(editorPlainText).join('');
  }
}
