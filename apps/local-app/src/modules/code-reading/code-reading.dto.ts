import { z } from 'zod';

export const CODE_TREE_MAX_DEPTH = 4;
export const CODE_TREE_DEFAULT_DEPTH = 2;
export const CODE_LIST_MAX_LIMIT = 500;
export const CODE_LIST_DEFAULT_LIMIT = 200;
export const CODE_GLOB_MAX_LENGTH = 256;
export const CODE_READ_DEFAULT_LINES = 200;
export const CODE_READ_MAX_LINES = 500;
export const CODE_SEARCH_TEXT_MAX_LENGTH = 256;
export const CODE_SEARCH_MAX_CONTEXT_LINES = 3;
export const CODE_SEARCH_MAX_PER_FILE = 50;

const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

/** A path relative to the checkout root; a trailing `/` is allowed. */
function isRelativePath(value: string): boolean {
  const trimmed = value.replace(/\/+$/, '');
  return (
    !value.startsWith('/') &&
    !CONTROL_CHARACTER.test(value) &&
    trimmed.split('/').every((segment) => segment !== '' && segment !== '..' && segment !== '.')
  );
}

const RelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isRelativePath, 'Give a path relative to the project root, without "..".');

const GlobSchema = z
  .string()
  .min(1)
  .max(CODE_GLOB_MAX_LENGTH)
  .refine(
    (glob) =>
      !glob.startsWith(':') &&
      !glob.startsWith('/') &&
      !glob.includes('..') &&
      !CONTROL_CHARACTER.test(glob),
    'The glob must not start with ":" or "/" and must not hold "..".',
  );

const CheckoutSchema = {
  projectId: z.string().uuid(),
  trackId: z.string().uuid().optional(),
};

export const GetCodeTreeSchema = z
  .object({
    ...CheckoutSchema,
    path: RelativePathSchema.optional(),
    depth: z.number().int().min(1).max(CODE_TREE_MAX_DEPTH).default(CODE_TREE_DEFAULT_DEPTH),
  })
  .strict();

export const ListCodeFilesSchema = z
  .object({
    ...CheckoutSchema,
    glob: GlobSchema.optional(),
    pathPrefix: RelativePathSchema.optional(),
    limit: z.number().int().min(1).max(CODE_LIST_MAX_LIMIT).default(CODE_LIST_DEFAULT_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export const ReadCodeFileSchema = z
  .object({
    ...CheckoutSchema,
    path: RelativePathSchema,
    startLine: z.number().int().min(1).default(1),
    endLine: z.number().int().min(1).optional(),
    expectedVersion: z.string().min(1).max(64).optional(),
  })
  .strict()
  .refine(({ startLine, endLine }) => endLine === undefined || endLine >= startLine, {
    path: ['endLine'],
    message: 'endLine must not be before startLine.',
  });

export const SearchCodeSchema = z
  .object({
    ...CheckoutSchema,
    text: z
      .string()
      .min(1)
      .max(CODE_SEARCH_TEXT_MAX_LENGTH)
      .refine(
        (text) => !/[\r\n]/.test(text),
        'Search matches one line: give text without line breaks.',
      ),
    regex: z.boolean().default(false),
    caseSensitive: z.boolean().default(true),
    wholeWord: z.boolean().default(false),
    glob: GlobSchema.optional(),
    pathPrefix: RelativePathSchema.optional(),
    output: z.enum(['files', 'lines']).default('files'),
    contextLines: z.number().int().min(0).max(CODE_SEARCH_MAX_CONTEXT_LINES).default(0),
    maxPerFile: z.number().int().min(1).max(CODE_SEARCH_MAX_PER_FILE).default(10),
    cursor: z.string().min(1).max(8192).optional(),
  })
  .strict();

/** The folder or file path of a validated input, without a trailing `/`; '' is the root. */
export function normalizeRelativePath(path: string | undefined): string {
  return (path ?? '').replace(/\/+$/, '');
}
