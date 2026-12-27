// Match bare LF (not preceded by CR). Negative lookbehind keeps already-correct
// CRLF intact, so applying this multiple times or to mixed content is safe.
const BARE_LF_RE = /(?<!\r)\n/g;

/**
 * Insert CR before any bare LF, leaving existing CRLF unchanged.
 * Only for the text of a tmux capture, which separates its rows with a bare LF. In live output
 * a bare LF is a cursor move of tmux: one row down, same column. xterm.js runs with
 * `convertEol: false`, so it reads each LF in that way.
 */
export function normalizeLineEndings(data: string): string {
  return data.replace(BARE_LF_RE, '\r\n');
}

export function stripFinalLineEnding(data: string): string {
  if (data.endsWith('\r\n')) return data.slice(0, -2);
  if (data.endsWith('\n')) return data.slice(0, -1);
  return data;
}
