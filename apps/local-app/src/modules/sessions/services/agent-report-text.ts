export interface FinalAnswer {
  turnId: string;
  completedAt: string;
  text: string;
}

export const MAX_REPORT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_REPORT_ID_BYTES = 512;

export function isReportIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    Buffer.byteLength(value) <= MAX_REPORT_ID_BYTES
  );
}

export function isReportText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= MAX_REPORT_TEXT_BYTES &&
    value.trim() !== ''
  );
}

const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi;
const URL_AUTH = /\b([a-z][a-z\d+.-]{0,31}:\/\/)[^\s/?#<>"`\\]*@/gi;
const AUTH_HEADER = /\b((?:proxy-)?authorization["']?\s*[:=]\s*)[^\r\n]+/gi;
const AUTH_VALUE = /\b(bearer\s+)[a-z\d._~+/=-]+/gi;
const ASSIGNMENT =
  /\b([\w.-]{0,80}(?:token|key|password|passwd|passphrase|secret|pwd)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|\S+?(?=\s|[,;&][\w.-]{1,80}[:=]|$))/gi;
const TOKEN =
  /\b(?:(?:dc[ok]_|sk-|[sr]k_(?:test|live)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|hf_|AIza|ya29\.)[\w.-]{8,}|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;

export function redactReportText(text: string): string {
  const safe = text
    .replace(PRIVATE_KEY, '[secret]')
    .replace(URL_AUTH, '$1')
    .replace(AUTH_HEADER, '$1[secret]')
    .replace(AUTH_VALUE, '$1[secret]')
    .replace(ASSIGNMENT, '$1[secret]')
    .replace(TOKEN, '[secret]');
  // Substrings in a replacement can otherwise keep the original backing string alive.
  return safe === text ? safe : Buffer.from(safe).toString();
}

const ACTION =
  /\b(?:recommend(?:ed|ation|ations)?|suggest(?:ed|ion|ions)?|decision|decided|action|next steps?|please|blocked|blocker|approval|follow[- ]?up|should|need(?:s)? to)\b/gi;

export function summarizeReport(text: string): { summary: string; truncated: boolean } {
  if (text.length <= 640) return { summary: text, truncated: false };
  const head = text
    .slice(0, 180)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  const tail = text
    .slice(-200)
    .replace(/^[\uDC00-\uDFFF]/, '')
    .trimStart();
  const parts = [head];
  const middle = text.slice(180, -200);
  let nextLine = 0;
  for (const { index } of middle.matchAll(ACTION)) {
    if (index < nextLine) continue;
    const start = Math.max(index - 20, middle.lastIndexOf('\n', index) + 1);
    const end = middle.indexOf('\n', index);
    nextLine = end < 0 ? middle.length : end + 1;
    const excerpt = middle
      .slice(start, Math.min(start + 120, nextLine))
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
      .trim();
    parts.push(excerpt);
    if (parts.length === 3 || end < 0) break;
  }
  return { summary: [...parts, tail].join('\n…\n'), truncated: true };
}
