import {
  richDocumentFingerprint,
  type ExternalRichDocumentV1,
} from '@/modules/external-integrations/models/external-rich-document';
import { findBaseline, readBaseline, sameContent } from './rich-edit-baseline';

// Pure rule with the server's own fingerprint function: the cheapest layer for
// "no check, no edit". The hook specs own the wiring.

function documentOf(text: string): ExternalRichDocumentV1 {
  return {
    version: 1,
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text, marks: [] }] }],
  };
}
const A = documentOf('A');
const B = documentOf('B');
const empty: ExternalRichDocumentV1 = { version: 1, blocks: [] };
const sessionOf = (document: ExternalRichDocumentV1) => ({
  baselineFingerprint: richDocumentFingerprint(document),
});

describe('rich edit baseline', () => {
  it('finds the origin that the session holds', () => {
    expect(findBaseline(sessionOf(B), [A, null, B])).toBe(B);
  });

  it.each([
    ['other content', sessionOf(B), A],
    ['no content', sessionOf(B), null],
    ['no fingerprint', { baselineFingerprint: null }, A],
    // Both sides are null here; that must not count as equal.
    ['content without a fingerprint', { baselineFingerprint: null }, empty],
  ])('finds nothing for %s', (_name, session, origin) => {
    expect(findBaseline(session, [origin])).toBeNull();
  });

  it('reads the current content only when the loaded content is not the baseline', async () => {
    const read = jest.fn().mockResolvedValue(B);
    await expect(readBaseline(sessionOf(A), A, read)).resolves.toBe(A);
    expect(read).not.toHaveBeenCalled();
    await expect(readBaseline(sessionOf(B), A, read)).resolves.toBe(B);
    await expect(readBaseline(sessionOf(documentOf('C')), A, read)).rejects.toThrow(/changing/);
  });

  it('compares content, not object identity', () => {
    expect(sameContent(A, documentOf('A'))).toBe(true);
    expect(sameContent(A, B)).toBe(false);
    expect(sameContent(null, null)).toBe(false);
  });
});
