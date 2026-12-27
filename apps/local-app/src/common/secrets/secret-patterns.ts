/**
 * Credential formats that every text masker recognizes. They are global
 * expressions: use them with `replace` or `matchAll`, which do not keep the
 * shared `lastIndex`.
 */

/** A private key block. Without its end line the match runs to the end of the text. */
export const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi;

/** The user information of a URL. Group 1 is the scheme with `://`. */
export const URL_AUTH = /\b([a-z][a-z\d+.-]{0,31}:\/\/)[^\s/?#<>"`\\]*@/gi;

/** Token formats with a known prefix or shape. */
export const TOKEN =
  /\b(?:(?:dc[ok]_|sk-|[sr]k_(?:test|live)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|hf_|AIza|ya29\.)[\w.-]{8,}|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g;
