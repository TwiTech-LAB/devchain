import { PRIVATE_KEY, TOKEN, URL_AUTH } from '../../common/secrets/secret-patterns';

export const SECRET_MARKER = '[secret]';

// Every rule replaces text inside one line, so line breaks and line numbers stay true.
const LINE_BREAK = /\r\n|\n|\r/g;
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----$/i;
const KEY_HEADER_LINE = /^[A-Za-z][A-Za-z0-9-]*:[^\r\n]*$/;
const KEY_MATERIAL_LINE = /^[\t ]*[A-Za-z0-9+/]+={0,2}[\t ]*$/;
const TOKEN_CHARS = 'A-Za-z0-9_~+/=\\-';
const AUTH_HEADER = new RegExp(
  `\\b((?:proxy-)?authorization["']?[ \\t]*[:=][ \\t]*["'\`]?)` +
    `((?:bearer|basic|digest|token|negotiate)[ \\t]+)?` +
    `([${TOKEN_CHARS}.]{16,})(?![${TOKEN_CHARS}.])`,
  'gi',
);
const ASSIGNMENT = new RegExp(
  `\\b([\\w.-]{0,80}(?:token|key|password|passwd|passphrase|secret|pwd)["']?[ \\t]*(?::=|[:=])[ \\t]*)` +
    `(?:(["'\`])((?:\\\\.|(?!\\2)[^\\\\\\r\\n])+)\\2|([${TOKEN_CHARS}]{16,})(?![\\w.(\\[<${TOKEN_CHARS}]))`,
  'gi',
);

/**
 * An unquoted value counts as a credential only when it holds a digit: identifiers,
 * property paths and calls (`row.id`, `generateSecret()`, `process.env.API_KEY`) stay.
 */
const looksGenerated = (value: string): boolean => /\d/.test(value);

/** A prefixed match of only lowercase letters is a name (`npm_config_cache`, `hf_hub_download`). */
const looksLikeName = (value: string): boolean => !/[\dA-Z]/.test(value);

function maskEachLine(text: string): string {
  return text
    .split(/(\r\n|\n|\r)/)
    .map((part, index) => (index % 2 === 1 ? part : SECRET_MARKER))
    .join('');
}

function lineEnd(text: string, from: number): { stop: number; next: number } {
  const breaks = new RegExp(LINE_BREAK.source, 'g');
  breaks.lastIndex = from;
  const found = breaks.exec(text);
  return found
    ? { stop: found.index, next: found.index + found[0].length }
    : { stop: text.length, next: text.length };
}

/** The end of an unclosed key: its header line, then RFC 1421 headers, one blank line and key material. */
function unclosedKeyEnd(text: string, start: number): number {
  let { stop: end, next } = lineEnd(text, start);
  let state: 'start' | 'headers' | 'blank' | 'material' = 'start';
  while (next < text.length) {
    const line = lineEnd(text, next);
    const content = text.slice(next, line.stop);
    if ((state === 'start' || state === 'headers') && KEY_HEADER_LINE.test(content)) {
      state = 'headers';
    } else if (state === 'headers' && content.trim() === '') {
      state = 'blank';
    } else if (KEY_MATERIAL_LINE.test(content)) {
      state = 'material';
    } else {
      break;
    }
    end = line.stop;
    next = line.next;
  }
  return end;
}

function maskPrivateKeys(text: string): string {
  const headers = [...text.matchAll(new RegExp(KEY_BEGIN.source, 'gi'))].map(({ index }) => index);
  if (headers.length === 0) return text;
  const block = new RegExp(PRIVATE_KEY.source, PRIVATE_KEY.flags.replace('g', ''));
  let masked = '';
  let copied = 0;
  for (const [i, start] of headers.entries()) {
    if (start < copied) continue;
    // Each search stops at the next header, so a file of unclosed headers stays linear.
    const found = block.exec(text.slice(start, headers[i + 1] ?? text.length));
    const closed = found !== null && found.index === 0 && KEY_END.test(found[0]);
    const end = closed ? start + found[0].length : unclosedKeyEnd(text, start);
    masked += text.slice(copied, start) + maskEachLine(text.slice(start, end));
    copied = end;
  }
  return masked + text.slice(copied);
}

/**
 * Replaces recognized credentials in source text with `[secret]`. It keeps every line
 * break, so the masked text has the same line count as the input. Best-effort: a
 * secret in an unknown format stays.
 */
export function maskCodeSecrets(text: string): string {
  const masked = maskPrivateKeys(text)
    .replace(URL_AUTH, (match, scheme: string) =>
      match.length === scheme.length + 1 ? match : `${scheme}${SECRET_MARKER}@`,
    )
    .replace(AUTH_HEADER, (match, prefix: string, scheme: string | undefined, value: string) =>
      scheme || looksGenerated(value) ? `${prefix}${scheme ?? ''}${SECRET_MARKER}` : match,
    )
    .replace(
      ASSIGNMENT,
      (match, prefix: string, quote?: string, quoted?: string, bare?: string) => {
        if (quote && quoted) return `${prefix}${quote}${SECRET_MARKER}${quote}`;
        return bare && looksGenerated(bare) ? `${prefix}${SECRET_MARKER}` : match;
      },
    )
    .replace(TOKEN, (match) => (looksLikeName(match) ? match : SECRET_MARKER));
  // Substrings in a replacement can otherwise keep the original backing string alive.
  return masked === text ? text : Buffer.from(masked).toString();
}

/** The number of lines of `text`; a final line break does not start another line. */
export function countLines(text: string): number {
  if (text === '') return 0;
  const breaks = text.match(LINE_BREAK)?.length ?? 0;
  return /[\r\n]$/.test(text) ? breaks : breaks + 1;
}
