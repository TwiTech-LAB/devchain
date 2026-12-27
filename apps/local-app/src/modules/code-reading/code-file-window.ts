import { CLIENT_READ_LINE_LIMIT_BYTES } from '../../common/constants/client-line-limits';

export const CODE_LINE_MAX_CHARACTERS = 1000;
// Room for the line number, the tab and the cut marker within the client line limit.
const LINE_TEXT_MAX_BYTES = CLIENT_READ_LINE_LIMIT_BYTES - 100;

/** The lines of `text` without their breaks; a final line break starts no new line. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (/[\r\n]$/.test(text)) lines.pop();
  return lines;
}

/**
 * The line as served: at most 1,000 characters and short enough for a client that cuts
 * lines by bytes. A cut line ends with a marker that gives the full length.
 */
export function cutLine(line: string): string {
  if (line.length <= CODE_LINE_MAX_CHARACTERS && Buffer.byteLength(line) <= LINE_TEXT_MAX_BYTES) {
    return line;
  }
  const characters = Array.from(line);
  let kept = 0;
  let bytes = 0;
  while (kept < characters.length && kept < CODE_LINE_MAX_CHARACTERS) {
    const size = Buffer.byteLength(characters[kept]);
    if (bytes + size > LINE_TEXT_MAX_BYTES) break;
    bytes += size;
    kept++;
  }
  if (kept === characters.length) return line;
  return `${characters.slice(0, kept).join('')} [line cut: ${kept} of ${characters.length} characters shown]`;
}
