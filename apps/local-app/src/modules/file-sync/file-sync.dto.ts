import { z } from 'zod';

/**
 * Syncthing answers POST /rest/db/scan only when the scan ends, and a folder's first
 * scan hashes every file, so a large project takes far longer than a normal REST call.
 * Scans for one folder serialize too, so the budget must cover a queued request
 * behind an in-progress scan of the same tree.
 */
export const SCAN_TIMEOUT_MS = 30 * 60_000;

/** A Syncthing device id: eight dash-separated groups of seven base32 characters. */
export const DeviceIdSchema = z.string().regex(/^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/);

export const PeerAddressSchema = z
  .string()
  .max(256)
  .regex(/^(tcp|quic):\/\/\S+$|^dynamic$/);

export const FolderTypeSchema = z.enum(['sendonly', 'receiveonly', 'sendreceive']);
export type FolderType = z.infer<typeof FolderTypeSchema>;

/** The id of a user folder shared with a VM, without its `share:` prefix: a hash of its path. */
const SHARE_ID_PATTERN = '[0-9a-f]{16}';
export const SHARE_FOLDER_PREFIX = 'share:';
/** The folder to share does not exist on this PC: one code for the request, the operation and file sync. */
export const SHARED_FOLDER_MISSING = 'SHARED_FOLDER_MISSING';

export const FolderIdSchema = z
  .string()
  .max(200)
  .regex(
    new RegExp(
      `^((?:code|git):[^:\\s]+|${SHARE_FOLDER_PREFIX}${SHARE_ID_PATTERN}|tx:[a-z0-9-]+:[^:\\s]+)$`,
    ),
  );

export const ShareIdSchema = z.string().regex(new RegExp(`^${SHARE_ID_PATTERN}$`));
export const ShareFolderIdSchema = z
  .string()
  .regex(new RegExp(`^${SHARE_FOLDER_PREFIX}${SHARE_ID_PATTERN}$`));

/** The Syncthing folder id of a share id. */
export function shareFolderIdOf(shareId: string): string {
  return `${SHARE_FOLDER_PREFIX}${shareId}`;
}

export function isShareFolderId(id: string): boolean {
  return ShareFolderIdSchema.safeParse(id).success;
}

/** The kind of a code or git folder id, the kinds of folder DevChain syncs for a project. */
export function projectFolderKind(id: string): 'code' | 'git' | null {
  if (id.startsWith('code:')) return 'code';
  if (id.startsWith('git:')) return 'git';
  return null;
}

/**
 * Syncthing's watcher never watches a folder again after it is deleted and created again. Until a
 * folder restart watches it again, only this full scan finds edits there.
 */
const RESCAN_INTERVAL_S = 300;
/**
 * A Git-folder restart does not watch `.git` again while the code folder watches the parent, so
 * Git changes there are found only by the periodic full scan, and Git folders scan often.
 */
const GIT_RESCAN_INTERVAL_S = 10;

/** The full rescan interval DevChain sets on a project folder or a shared user folder. */
export function folderRescanIntervalS(kind: 'code' | 'git' | 'share'): number {
  return kind === 'git' ? GIT_RESCAN_INTERVAL_S : RESCAN_INTERVAL_S;
}

/** The cap of each ignore list: the user's own, and the patterns DevChain manages. */
export const IGNORE_PATTERNS_MAX = 200;
/** The longest ignore pattern the server accepts. */
export const IGNORE_PATTERN_MAX_LENGTH = 256;
/** The 409 code of a save whose list changed since the editor read it. */
export const FILE_SYNC_IGNORES_CHANGED = 'FILE_SYNC_IGNORES_CHANGED';
const IgnorePatternSchema = z.string().min(1).max(IGNORE_PATTERN_MAX_LENGTH);
export const IgnorePatternsSchema = z.array(IgnorePatternSchema).max(IGNORE_PATTERNS_MAX);

/**
 * Build and dependency directories no project needs on both sides. `(?d)`
 * lets Syncthing delete an ignored directory when its parent is deleted.
 * `.env` files are deliberately not ignored; `.gitignore` is never consulted.
 */
export const DEFAULT_FILE_SYNC_IGNORES: readonly string[] = [
  'node_modules',
  'dist',
  'build',
  '.next',
  'target',
  '.venv',
  '__pycache__',
  '.turbo',
  'coverage',
].map((name) => `(?d)${name}`);
export const CODE_SYSTEM_IGNORE = '/.git';

/** The code folder's installed ignores: the system pattern, then managed exclusions, then the user's. */
export function codeIgnores(managed: string[], user: string[]): string[] {
  // Syncthing uses the first matching pattern: managed exclusions must precede
  // user negations. Keep this union out of the user's editable ignore list.
  return [...new Set([CODE_SYSTEM_IGNORE, ...managed, ...user])];
}

/** Lane admin records under `.git/worktrees` hold machine paths; lane creation requires this ignore. */
export const WORKTREES_GIT_IGNORE = '/worktrees';

/** The git folder's ignores; hooks and index stay per side once the VM owns git. */
export function gitIgnores(connected: boolean): string[] {
  return connected
    ? ['*.lock', '/hooks', '/index', WORKTREES_GIT_IGNORE]
    : ['*.lock', WORKTREES_GIT_IGNORE];
}
/** The leading system pattern does not consume either editable list's allowance. */
export const FolderIgnoresSchema = z
  .array(IgnorePatternSchema)
  .max(2 * IGNORE_PATTERNS_MAX + 1)
  .refine(
    (patterns) => patterns.length <= 2 * IGNORE_PATTERNS_MAX || patterns[0] === CODE_SYSTEM_IGNORE,
    'Only the leading system pattern is outside the installed ignore cap',
  );

export const SyncDeviceSchema = z.object({ deviceId: DeviceIdSchema, address: PeerAddressSchema });
export type SyncDevice = z.infer<typeof SyncDeviceSchema>;

const BackupSegmentSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^/\\\0]+$/)
  .refine((value) => value !== '.' && value !== '..');
export const ForceCopySchema = z.object({ operationId: BackupSegmentSchema }).strict();
export const ForceCopyBackupRequestSchema = z
  .object({
    projectId: BackupSegmentSchema,
    kind: z.enum(['code', 'git']),
    forceCopy: ForceCopySchema,
  })
  .strict();
export type ForceCopyBackupRequest = z.infer<typeof ForceCopyBackupRequestSchema>;
export const ForceCopyBackupSchema = z.object({ path: z.string() });
export type ForceCopyBackup = z.infer<typeof ForceCopyBackupSchema>;
export const RECEIVE_ONLY_SAMPLE_MAX = 200;
/** Syncthing's error for a file that changed while it was pulled; Syncthing retries it. */
export const TRANSIENT_SYNC_ERROR = 'file modified but not rescanned; will try again later';
export const isTransientSyncError = (error: string): boolean =>
  error.toLowerCase().includes(TRANSIENT_SYNC_ERROR);
export const ReceiveOnlyChangesSchema = z.object({
  count: z.number().int().nonnegative(),
  sample: z.array(z.string()).max(RECEIVE_ONLY_SAMPLE_MAX),
});
export type ReceiveOnlyChanges = z.infer<typeof ReceiveOnlyChangesSchema>;

export const SyncFolderRequestSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    kind: z.enum(['code', 'git']),
    type: FolderTypeSchema,
    peerDeviceId: DeviceIdSchema,
    ignores: FolderIgnoresSchema,
    /** Leaves the folder paused, so the caller can unpause both sides in order. */
    paused: z.boolean().optional(),
    forceCopy: ForceCopySchema.optional(),
  })
  .strict()
  .refine((request) => !request.forceCopy || request.type === 'receiveonly', {
    message: 'Force copy backups require a receive-only folder',
  });
export type SyncFolderRequest = z.infer<typeof SyncFolderRequestSchema>;

/** The patterns installed on a shared user folder; it has no system pattern. */
export const ShareIgnoresSchema = z.array(IgnorePatternSchema).max(2 * IGNORE_PATTERNS_MAX);

/** Each side computes the folder id from `path` and checks the path itself. */
export const ShareFolderRequestSchema = z
  .object({
    path: z.string().min(1).max(4096),
    type: FolderTypeSchema,
    peerDeviceId: DeviceIdSchema,
    ignores: ShareIgnoresSchema,
    /** Leaves the folder paused, so the caller can unpause both sides in order. */
    paused: z.boolean().optional(),
    /** Keeps replaced and deleted files of the first copy in a backup. */
    backup: ForceCopySchema.optional(),
  })
  .strict()
  .refine((request) => !request.backup || request.type === 'receiveonly', {
    message: 'Share backups require a receive-only folder',
  });
export type ShareFolderRequest = z.infer<typeof ShareFolderRequestSchema>;

export const ShareBackupRequestSchema = z
  .object({ shareId: ShareIdSchema, backup: ForceCopySchema })
  .strict();
export type ShareBackupRequest = z.infer<typeof ShareBackupRequestSchema>;

export const ShareIgnoresRequestSchema = z.object({ ignores: ShareIgnoresSchema }).strict();

export const SyncFolderSchema = z.object({
  id: FolderIdSchema,
  path: z.string(),
  type: FolderTypeSchema,
  paused: z.boolean(),
  backupPath: z.string().optional(),
});
export type SyncFolder = z.infer<typeof SyncFolderSchema>;

export const SyncFolderConfigurationSchema = z.object({
  type: FolderTypeSchema,
  paused: z.boolean(),
  devices: z.array(z.object({ deviceID: z.string() })),
});
export type SyncFolderConfiguration = z.infer<typeof SyncFolderConfigurationSchema>;

export const SyncFolderIgnoresSchema = z.object({ ignore: z.array(z.string()) });
export type SyncFolderIgnores = z.infer<typeof SyncFolderIgnoresSchema>;

export const SyncFolderPatchSchema = z
  .object({
    type: FolderTypeSchema.optional(),
    paused: z.boolean().optional(),
    ignores: FolderIgnoresSchema.optional(),
  })
  .strict()
  .refine(
    (patch) =>
      patch.type !== undefined || patch.paused !== undefined || patch.ignores !== undefined,
    {
      message: 'type, paused or ignores is required',
    },
  );
export type SyncFolderPatch = z.infer<typeof SyncFolderPatchSchema>;

export const SyncStatusQuerySchema = z
  .object({
    folder: FolderIdSchema,
    device: DeviceIdSchema.optional(),
    errors: z.literal('all').optional(),
  })
  .strict();

export interface SyncStatusOptions {
  allErrors?: boolean;
  /** Rejects when the error sample cannot be read, instead of answering with no sample. */
  strictErrors?: boolean;
}

export const FolderSyncStatusSchema = z.object({
  folderId: z.string(),
  state: z.string(),
  error: z.string().optional(),
  errors: z.number().optional(),
  pullErrors: z.number().optional(),
  sequence: z.number().int().nonnegative().optional(),
  /** Sampled by default; the allErrors option requests the complete list. */
  fileErrors: z.array(z.object({ path: z.string(), error: z.string() })).optional(),
  localFiles: z.number(),
  localDirectories: z.number(),
  globalFiles: z.number(),
  globalDirectories: z.number(),
  needTotalItems: z.number(),
  needBytes: z.number(),
  receiveOnlyChangedFiles: z.number(),
  /** Optional because an older VM does not send them. */
  receiveOnlyChangedDeletes: z.number().optional(),
  receiveOnlyChangedSymlinks: z.number().optional(),
  globalBytes: z.number().optional(),
  needDeletes: z.number().optional(),
  watchError: z.string().optional(),
  /** This side's view of the peer's copy; present when the status was asked for a device. */
  peer: z
    .object({
      deviceId: z.string(),
      completion: z.number(),
      needItems: z.number(),
      needBytes: z.number(),
      /** Deletions the peer still needs; `needItems` does not count them. */
      needDeletes: z.number().optional(),
      remoteState: z.string(),
    })
    .nullable(),
});
export type FolderSyncStatus = z.infer<typeof FolderSyncStatusSchema>;

/** Directories with non-deletable ignored files can remain after a revert. */
export function revertibleReceiveOnlyCount(status: FolderSyncStatus): number {
  return (
    status.receiveOnlyChangedFiles +
    (status.receiveOnlyChangedDeletes ?? 0) +
    (status.receiveOnlyChangedSymlinks ?? 0)
  );
}

/** The files of a folder that fail to sync, without the files that Syncthing retries. */
export function failedCount(status: FolderSyncStatus): number {
  const files = status.fileErrors ?? [];
  if (files.length === 0) return status.errors ?? 0;
  const failed = files.filter((file) => !isTransientSyncError(file.error)).length;
  // fileErrors is a sample; scale it to the full count when every sampled file failed for real.
  return failed === files.length ? Math.max(failed, status.errors ?? 0) : failed;
}

/** Reports retain full counts while bounding the paths stored in operation details. */
export const FILE_SYNC_REPORT_SAMPLE = 20;
export const CONFLICT_BASELINE_MAX = 1000;
export const ConflictBaselineSchema = z.union([
  z.object({
    baselineOverCap: z.literal(false),
    paths: z.array(z.string()).max(CONFLICT_BASELINE_MAX),
  }),
  z.object({ baselineOverCap: z.literal(true) }).strict(),
]);
export type ConflictBaseline = z.infer<typeof ConflictBaselineSchema>;
export const RemoteNeedQuerySchema = z.object({ device: DeviceIdSchema }).strict();
export const RemoteNeedThroughQuerySchema = z
  .object({
    device: DeviceIdSchema,
    sequence: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()),
  })
  .strict();
export const RemoteNeedSchema = z.object({
  total: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  sample: z
    .array(z.object({ path: z.string(), deleted: z.boolean() }))
    .max(FILE_SYNC_REPORT_SAMPLE),
  conflictPaths: z.array(z.string()).max(CONFLICT_BASELINE_MAX),
  conflictsOverCap: z.boolean(),
});
export type RemoteNeed = z.infer<typeof RemoteNeedSchema>;
/** Names the peer still needs, of changes up to a recorded sequence; see `remoteNeedThrough`. */
export const RemoteNeedNamesSchema = z.object({ names: z.array(z.string()) });

export const ConflictReportSchema = z.object({
  total: z.number().int().nonnegative(),
  sample: z.array(z.string()).max(FILE_SYNC_REPORT_SAMPLE),
  baselineOverCap: z.boolean().optional(),
});
export type ConflictReport = z.infer<typeof ConflictReportSchema>;

/** `null` returns the project to the default patterns. */
export const IgnoresBodySchema = z
  .object({ ignores: IgnorePatternsSchema.nullable(), revision: z.number().int().nonnegative() })
  .strict();
