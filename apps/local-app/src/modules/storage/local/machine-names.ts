import { execFileSync } from 'node:child_process';
import { createHmac, scryptSync } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createLogger } from '../../../common/logging/logger';

const logger = createLogger('MachineNames');

const MARK_CONTEXT = 'devchain-machine-names-v1';
const MACHINE_ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
const IOREG_ARGS = ['-rd1', '-c', 'IOPlatformExpertDevice'];
const IOREG_TIMEOUT_MS = 2000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_LENGTH = 512;
const NEWEST_NAMES = 49;

const MARKED_LINE = /^([0-9a-f]{32}) (.*)$/;
/** `<host>:<user>`. The host part has no space, so a marked line never reads as a plain name. */
const NAME = /^[^\s:#][^\s:]*:\S(?:.*\S)?$/;

const REVIEW_NOTE =
  '# DevChain found the next name in its database. Remove the "#" only if it is an old name of this computer.';

export const MACHINE_NAMES_UNKNOWN = 'MACHINE_NAMES_UNKNOWN';

/** The names could not be read, so nobody can say that a value belongs to another computer. */
export class MachineNamesUnknownError extends Error {
  readonly code = MACHINE_NAMES_UNKNOWN;

  constructor() {
    super('The earlier names of this computer are not known now.');
  }
}

export interface EarlierNames {
  /** Newest first. */
  names: string[];
  /** False when a name can be missing here because a file could not be read. */
  known: boolean;
}

/** `none`: this system has no usable ID. `unknown`: it has one that cannot be read now. */
type Mark = { state: 'mark'; mark: string } | { state: 'none' } | { state: 'unknown' };

/** The name that the keys of the local stores use. */
export function currentMachineName(): string {
  return `${hostname()}:${userInfo().username}`;
}

/** Never from `XDG_*`: a service and a shell can have different values. */
export function machineNamesFile(home: string = homedir()): string {
  const state =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : join(home, '.local', 'state');
  return join(state, 'devchain', 'machine-names');
}

/**
 * The names that this computer had, in a file outside the database and `~/.devchain`, so that a
 * copy of these two does not hold them. Format and faults: docs/vault.md, "Earlier names of this
 * computer".
 *
 * A line is only ever added, never changed or removed: two processes write without a lock. No
 * method throws, because the current name opens every value without this file. Logs hold no name.
 */
export class MachineNames {
  constructor(private readonly file: string = machineNamesFile()) {}

  /** Adds the name for this computer when it is missing. */
  remember(name: string): void {
    const mark = readMark();
    if (mark.state !== 'mark' || !NAME.test(name)) return;
    const lines = this.readLines();
    if (lines === null) return;
    const marked = lines.filter((line) => MARKED_LINE.exec(line)?.[1] === mark.mark);
    if (namesIn(marked, mark.mark).includes(name)) return;
    this.append(`${mark.mark} ${name}`);
  }

  /** Adds a name that is not used until a person removes the `#`. False when it is not in the file. */
  keepForReview(name: string): boolean {
    if (!NAME.test(name)) return false;
    const lines = this.readLines();
    if (lines === null) return false;
    if (lines.includes(name) || lines.includes(`# ${name}`)) return true;
    if (!this.append(`${REVIEW_NOTE}\n# ${name}`)) return false;
    logger.warn(
      { file: this.shownPath() },
      'The database holds the name of a computer. It is not used until you confirm it in the file',
    );
    return true;
  }

  earlier(): EarlierNames {
    const mark = readMark();
    const lines = this.readLines();
    return {
      names: namesIn(lines ?? [], mark.state === 'mark' ? mark.mark : null),
      known: lines !== null && mark.state !== 'unknown',
    };
  }

  /** Null when the content is not known. Only a file that does not exist has no lines. */
  private readLines(): string[] | null {
    let fd: number | undefined;
    try {
      fd = openSync(
        this.file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, // A pipe must not block.
      );
      const stats = fstatSync(fd);
      if (!stats.isFile()) return this.unknown('NOT_A_FILE');
      if (stats.size > MAX_FILE_BYTES) return this.unknown('TOO_LARGE');
      const lines = textLines(readFileSync(fd));
      return lines ?? this.unknown('NOT_TEXT');
    } catch (error) {
      const code = codeOf(error);
      return code === 'ENOENT' && !this.hasDanglingFolder() ? [] : this.unknown(code);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** A folder above can be a link to a disk that is not mounted now; the file can be on it. */
  private hasDanglingFolder(): boolean {
    for (let dir = dirname(this.file); dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(dir)) return false;
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    }
    return false;
  }

  /** One write, so that lines of two processes do not mix. */
  private append(text: string): boolean {
    let fd: number | undefined;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      fd = openSync(
        this.file,
        constants.O_WRONLY |
          constants.O_APPEND |
          constants.O_CREAT |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
        0o600,
      );
      if (!fstatSync(fd).isFile()) throw Object.assign(new Error(), { code: 'NOT_A_FILE' });
      // The first line break ends a half line of a crash.
      const data = Buffer.from(`\n${text}\n`, 'utf8');
      if (writeSync(fd, data) !== data.length) throw Object.assign(new Error(), { code: 'ENOSPC' });
      return true;
    } catch (error) {
      warnOnce(`${this.file}:write:${codeOf(error)}`, () =>
        logger.warn(
          { file: this.shownPath(), code: codeOf(error) },
          'The name of this computer could not be saved. After a rename, stored logins and keys may not open',
        ),
      );
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private unknown(code: string): null {
    warnOnce(`${this.file}:read:${code}`, () =>
      logger.warn(
        { file: this.shownPath(), code },
        'The earlier names of this computer could not be read. Repair the rights or the content of this file',
      ),
    );
    return null;
  }

  /** The home folder can hold the user name. */
  private shownPath(): string {
    const home = homedir();
    return this.file.startsWith(`${home}/`) ? `~${this.file.slice(home.length)}` : this.file;
  }
}

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 32;

/** The keys that one store derives from its `secret.key` and a computer name. */
export class MachineNameKeys {
  private secret: Buffer | null = null;
  private readonly keys = new Map<string, Buffer>();
  private lastOpened: string | null = null;

  constructor(
    private readonly salt: Buffer,
    private readonly names: MachineNames,
  ) {}

  /** Each new name costs an scrypt run. */
  derive(secret: Buffer, name: string): Buffer {
    if (!this.secret?.equals(secret)) {
      this.keys.clear();
      this.secret = secret;
    }
    let key = this.keys.get(name);
    if (!key) {
      const password = Buffer.concat([secret, Buffer.from(name, 'utf8')]);
      key = scryptSync(password, this.salt, KEY_LENGTH, SCRYPT_OPTIONS);
      this.keys.set(name, key);
    }
    return key;
  }

  /**
   * Tries the name that opened the last value, the current name and the earlier ones. Returns null
   * when none opens it. Throws `MachineNamesUnknownError` when another name could still open it.
   * `readSecret` returns null when there is no secret.
   */
  open(
    readSecret: () => Buffer | null,
    currentName: string,
    unseal: (key: Buffer) => string | null,
  ): string | null {
    // Without the secret file, a process that has the key goes on.
    const lastKey = this.lastOpened === null ? undefined : this.keys.get(this.lastOpened);
    const known = lastKey ? unseal(lastKey) : null;
    if (known !== null) return known;
    const secret = readSecret();
    if (!secret) return null;
    const tryName = (name: string): string | null => {
      const value = unseal(this.derive(secret, name));
      if (value !== null) this.lastOpened = name;
      return value;
    };
    const current = tryName(currentName);
    if (current !== null) return current;
    const earlier = this.names.earlier();
    for (const name of earlier.names) {
      const value = name === currentName ? null : tryName(name);
      if (value !== null) return value;
    }
    if (!earlier.known) throw new MachineNamesUnknownError();
    return null;
  }
}

/** The first name, because it can hold the oldest key pair, and the newest ones; newest first. */
function namesIn(lines: string[], mark: string | null): string[] {
  const names = lines.flatMap((line) => {
    const marked = MARKED_LINE.exec(line);
    const name = marked ? marked[2] : line;
    return (!marked || marked[1] === mark) && NAME.test(name) ? [name] : [];
  });
  if (names.length === 0) return [];
  const newest = [...new Set(names.reverse())];
  const first = names[names.length - 1];
  return [...new Set([...newest.filter((name) => name !== first).slice(0, NEWEST_NAMES), first])];
}

/** The trimmed lines of a text; null for other content. */
function textLines(content: Buffer): string[] | null {
  const lines = content
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim());
  // A half line of a crash can end inside a character.
  const broken = (line: string) =>
    line.includes('\0') || (line.includes('\uFFFD') && !MARKED_LINE.test(line));
  if (lines.some(broken)) return null;
  return lines.filter((line) => line.length <= MAX_LINE_LENGTH && !line.includes('\uFFFD'));
}

/** Tells the computers of a shared home folder apart. The ID itself is never written or logged. */
function readMark(): Mark {
  const id = process.platform === 'darwin' ? macInstallationId() : linuxInstallationId();
  if (id === 'unknown') return { state: 'unknown' };
  if (id === null) return { state: 'none' };
  const mark = createHmac('sha256', id).update(MARK_CONTEXT).digest('hex').slice(0, 32);
  return { state: 'mark', mark };
}

function linuxInstallationId(): string | 'unknown' | null {
  if (process.platform !== 'linux') return null;
  for (const file of MACHINE_ID_FILES) {
    try {
      const id = readFileSync(file, 'utf8').trim();
      if (/^[0-9a-f]{32}$/i.test(id)) return id.toLowerCase();
    } catch (error) {
      const code = codeOf(error);
      if (code === 'ENOENT') continue;
      warnOnce(`${file}:read:${code}`, () =>
        logger.warn(
          { file, code },
          'The ID of this computer could not be read. Repair the rights or the content of this file',
        ),
      );
      return 'unknown';
    }
  }
  return null;
}

let macId: string | null | undefined;

/** Asked once for each process, because the command can block for its whole time limit. */
function macInstallationId(): string | null {
  if (macId !== undefined) return macId;
  macId = null;
  try {
    const output = execFileSync('/usr/sbin/ioreg', IOREG_ARGS, {
      encoding: 'utf8',
      timeout: IOREG_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const uuid = /"IOPlatformUUID"\s*=\s*"([^"]*)"/.exec(output)?.[1] ?? '';
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)) macId = uuid.toLowerCase();
  } catch (error) {
    logger.warn({ code: codeOf(error) }, 'The ID of this computer could not be read');
  }
  return macId;
}

const warned = new Set<string>();

/** Several stores use one file, and each save tries again. */
function warnOnce(key: string, warn: () => void): void {
  if (warned.has(key)) return;
  warned.add(key);
  warn();
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN';
}
