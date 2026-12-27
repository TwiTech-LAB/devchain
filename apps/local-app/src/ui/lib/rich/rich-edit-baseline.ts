import type { ExternalEditSessionView } from '@/modules/external-integrations/models/external-edit-session.models';
import {
  richDocumentFingerprint,
  type ExternalRichDocumentV1,
} from '@/modules/external-integrations/models/external-rich-document';

/**
 * The server compares the remote content only with the session baseline. An
 * edit of any other content would therefore overwrite a newer remote change
 * without a warning. Every start, renewal, reload and save goes through the
 * check in this module; a missing document or fingerprint never passes it.
 */

type Session = Pick<ExternalEditSessionView, 'baselineFingerprint'>;

export function sameContent(
  left: ExternalRichDocumentV1 | null | undefined,
  right: ExternalRichDocumentV1 | null | undefined,
): boolean {
  return !!left && !!right && richDocumentFingerprint(left) === richDocumentFingerprint(right);
}

/** The document among `origins` that the session holds as its baseline. */
export function findBaseline(
  session: Session,
  origins: ReadonlyArray<ExternalRichDocumentV1 | null | undefined>,
): ExternalRichDocumentV1 | null {
  const { baselineFingerprint } = session;
  if (!baselineFingerprint) return null;
  return (
    origins.find((origin) => !!origin && richDocumentFingerprint(origin) === baselineFingerprint) ??
    null
  );
}

/**
 * The content that an editor of this session may start from: the loaded
 * document, or else one fresh read. Throws when neither is the baseline.
 */
export async function readBaseline(
  session: Session,
  loaded: ExternalRichDocumentV1 | null,
  readCurrent: () => Promise<ExternalRichDocumentV1 | null>,
): Promise<ExternalRichDocumentV1> {
  const document = findBaseline(session, [loaded]) ?? findBaseline(session, [await readCurrent()]);
  if (document === null) {
    throw new Error('The content is changing at the provider. Wait a moment, then try again.');
  }
  return document;
}
