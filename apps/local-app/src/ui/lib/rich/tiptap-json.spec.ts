import {
  canonicalToTipTapJson,
  editorPlainText,
  richDraftFromEditor,
  type TipTapNode,
} from '@/ui/lib/rich/tiptap-json';
import {
  RICH_MAX_TEXT_RUN_LENGTH,
  type ExternalRichDocumentV1,
  type ExternalRichMark,
  type ExternalRichTextRun,
} from '@/modules/external-integrations/models/external-rich-document';

// Pure conversion contract — the cheapest reliable layer.

function text(value: string, marks: ExternalRichMark[] = []): ExternalRichTextRun {
  return { type: 'text', text: value, marks };
}

const DOCUMENT: ExternalRichDocumentV1 = {
  version: 1,
  blocks: [
    { type: 'heading', level: 3, content: [text('Head')] },
    {
      type: 'paragraph',
      content: [
        text('a '),
        text('b', [{ type: 'bold' }]),
        { type: 'hardBreak' },
        text('c', [{ type: 'code' }]),
        text('d', [{ type: 'link', href: 'https://example.com/d' }]),
        text('e', [{ type: 'italic' }]),
      ],
    },
    { type: 'bulletList', items: [[text('one')], [text('two')]] },
    { type: 'blockquote', paragraphs: [[text('q1')], [text('q2')]] },
  ],
};

function node(type: string, ...content: TipTapNode[]): TipTapNode {
  return { type, content };
}

function run(value: string, ...marks: NonNullable<TipTapNode['marks']>): TipTapNode {
  return { type: 'text', text: value, marks };
}

function convert(...blocks: TipTapNode[]) {
  return richDraftFromEditor(node('doc', ...blocks)).conversion;
}

const paragraph = (value: string) => node('paragraph', run(value));

describe('tiptap-json conversion', () => {
  it('round-trips every closed construct losslessly', () => {
    expect(richDraftFromEditor(canonicalToTipTapJson(DOCUMENT)).conversion).toEqual({
      ok: true,
      document: DOCUMENT,
    });
  });

  it('produces editor nodes the configured schema understands', () => {
    const json = canonicalToTipTapJson(DOCUMENT);
    const types = new Set<string>();
    const visit = (node: Record<string, unknown>): void => {
      types.add(String(node.type));
      if (Array.isArray(node.content)) {
        (node.content as Array<Record<string, unknown>>).forEach(visit);
      }
    };
    visit(json as Record<string, unknown>);
    expect([...types].sort()).toEqual([
      'blockquote',
      'bulletList',
      'doc',
      'hardBreak',
      'heading',
      'listItem',
      'paragraph',
      'text',
    ]);
  });

  it('maps marks both ways', () => {
    const json = canonicalToTipTapJson(DOCUMENT);
    const serialized = JSON.stringify(json);
    expect(serialized).toContain('"type":"bold"');
    expect(serialized).toContain('"type":"italic"');
    expect(serialized).toContain('"type":"code"');
    expect(serialized).toContain('"type":"link"');
    expect(serialized).toContain('"href":"https://example.com/d"');
  });

  it('leaves out blank lines and empty bullets', () => {
    expect(
      convert(
        node('paragraph'),
        paragraph('kept'),
        paragraph('  '),
        node(
          'bulletList',
          node('listItem', paragraph('item'), node('paragraph')),
          node('listItem', node('paragraph')),
        ),
      ),
    ).toEqual({
      ok: true,
      document: {
        version: 1,
        blocks: [
          { type: 'paragraph', content: [text('kept')] },
          { type: 'bulletList', items: [[text('item')]] },
        ],
      },
    });
  });

  const kept = paragraph('kept');
  it.each<[string, string, TipTapNode[]]>([
    ['no text', 'empty', [node('paragraph')]],
    ['only line breaks', 'empty', [node('paragraph', { type: 'hardBreak' })]],
    ['an unknown block', 'unsupported_content', [kept, node('orderedList', kept)]],
    ['an unknown block without text', 'unsupported_content', [kept, node('horizontalRule')]],
    [
      'an unknown inline node',
      'unsupported_content',
      [kept, node('paragraph', { type: 'mention' })],
    ],
    [
      'an unknown mark',
      'unsupported_content',
      [node('paragraph', run('kept', { type: 'strike' }))],
    ],
    [
      'an invalid heading level',
      'unsupported_content',
      [{ type: 'heading', attrs: { level: 9 }, content: [run('x')] }],
    ],
    [
      'a mailto link',
      'unsupported_link',
      [node('paragraph', run('x', { type: 'link', attrs: { href: 'mailto:a@example.com' } }))],
    ],
    [
      'a list inside a list item',
      'unsupported_nesting',
      [
        node(
          'bulletList',
          node('listItem', kept, node('bulletList', node('listItem', paragraph('nested')))),
        ),
      ],
    ],
    [
      'two paragraphs in one list item',
      'unsupported_nesting',
      [node('bulletList', node('listItem', kept, paragraph('second')))],
    ],
    [
      'a list inside a quote',
      'unsupported_nesting',
      [node('blockquote', kept, node('bulletList', node('listItem', paragraph('nested'))))],
    ],
    ['text over the size limit', 'too_long', [paragraph('x'.repeat(RICH_MAX_TEXT_RUN_LENGTH + 1))]],
  ])('refuses the whole document for %s', (_name, refusal, blocks) => {
    expect(convert(...blocks)).toEqual({ ok: false, refusal });
  });

  it('copies all editor text, including content that Save refuses', () => {
    expect(
      editorPlainText(
        node(
          'doc',
          { type: 'heading', attrs: { level: 2 }, content: [run('Title')] },
          node(
            'bulletList',
            node(
              'listItem',
              paragraph('one'),
              node('bulletList', node('listItem', paragraph('nested'))),
            ),
          ),
          node('blockquote', paragraph('q1'), paragraph('q2')),
        ),
      ),
    ).toBe('## Title\n- one\n  - nested\n> q1\n> q2');
  });
});
