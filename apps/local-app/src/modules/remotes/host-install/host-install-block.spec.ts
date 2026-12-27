import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  generateHostInstallBlock,
  HOST_INSTALL_START_MARKER,
  type HostInstallBlockOptions,
} from './host-install-block';

const REQUIRED_FLAGS = ['cx16', 'pni', 'ssse3', 'sse4_1', 'sse4_2', 'popcnt', 'pclmulqdq'];
const CPU_FLAGS = {
  host: 'fpu cx16 pni ssse3 sse4_1 sse4_2 popcnt pclmulqdq aes avx',
  'x86-64-v2-AES': 'fpu cx16 pni ssse3 sse4_1 sse4_2 popcnt aes',
  kvm64: 'fpu cx16 pni sse sse2',
};
const cpuInfo = (flags: string, count = 2) =>
  Array.from({ length: count }, (_, index) => `processor : ${index}\nflags : ${flags}\n`).join(
    '\n',
  );

const ARCHIVE = Buffer.from('packed bootstrap fixture');
const FAKE_COMMAND = `#!/bin/bash
name="\${0##*/}"
printf '%s\\t%s\\n' "$name" "$*" >> "$FAKE_LOG"
# usage: fake_lock_refusal <counter> <refusals> <message> <status>; the first calls fail on a lock
fake_lock_refusal() {
  local calls=0
  [[ -f "$FAKE_LOG.$1" ]] && calls="$(/bin/cat "$FAKE_LOG.$1")"
  calls=$((calls + 1))
  printf '%s' "$calls" > "$FAKE_LOG.$1"
  if (( calls <= $2 )); then printf '%s\\n' "$3" >&2; exit "$4"; fi
}
case "$name" in
  apt-get)
    if [[ " $* " == *' update '* && -n "\${FAKE_APT_LOCK_TIMES:-}" ]]; then
      fake_lock_refusal apt-calls "$FAKE_APT_LOCK_TIMES" \
        'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 123 (apt-get)' 100
    fi
    if [[ " $* " == *' update '* ]]; then
      if [[ "\${FAKE_APT_UPDATE_EXIT:-0}" != 0 ]]; then
        printf 'E: Package index download failed.\\n' >&2
        exit "$FAKE_APT_UPDATE_EXIT"
      fi
    fi
    if [[ " $* " == *' -s install '* && -n "\${FAKE_UPGRADE_TOOL:-}" && " $* " == *" $FAKE_UPGRADE_TOOL "* ]]; then
      printf 'Inst libshared [1.0] (2.0 Ubuntu [amd64])\\nInst %s (1.0 Ubuntu [amd64])\\n' "$FAKE_UPGRADE_TOOL"
    fi
    if [[ " $* " == *' -o '*' install '* && -f "$FAKE_LOG.broken" ]]; then
      printf '1 not fully installed or removed.\\nE: Sub-process /usr/bin/dpkg returned an error code (1)\\n' >&2
      exit 100
    fi
    if [[ " $* " == *' -o '*' install '* && -n "\${FAKE_BROKEN_TOOL:-}" && " $* " == *" $FAKE_BROKEN_TOOL "* ]]; then
      printf '%s' "$FAKE_BROKEN_TOOL" > "$FAKE_LOG.broken"
      printf 'dpkg: error processing package %s (--configure)\\n' "$FAKE_BROKEN_TOOL" >&2
      exit 100
    fi
    if [[ " $* " == *' install '* && -n "\${FAKE_APT_FAILED_PACKAGE:-}" && " $* " == *" $FAKE_APT_FAILED_PACKAGE "* ]]; then
      printf 'E: Unable to locate package %s\\n' "$FAKE_APT_FAILED_PACKAGE" >&2
      exit 100
    fi
    if [[ " $* " == *' -s '* ]]; then
      printf '%b\\n' "\${FAKE_PURGE_PREVIEW:-Remv gnome-keyring [1.0]}"
    fi
    ;;
  apt-cache)
    # like apt, the label is translated unless LC_ALL=C
    label=Candidato
    [[ "\${LC_ALL:-}" != C ]] || label=Candidate
    if [[ "\${FAKE_SYNCTHING_CANDIDATE-2.1.5}" != '' ]]; then
      printf 'syncthing:\\n  Installed: (none)\\n  %s: %s\\n  Version table:\\n' "$label" "\${FAKE_SYNCTHING_CANDIDATE-2.1.5}"
    fi
    ;;
  curl)
    url="\${!#}"
    if [[ "$url" == */devchain-cli/* ]]; then
      printf '%s' "\${FAKE_VERSION_STATUS:-200}"
      exit "\${FAKE_VERSION_EXIT:-0}"
    fi
    if [[ "$*" == *'-fsSI'* ]]; then
      [[ -z "\${FAKE_REACH_FAIL:-}" || "$url" != *"$FAKE_REACH_FAIL"* ]]
      return_code=$?
      (( return_code == 0 )) || exit "$return_code"
    fi
    out=''
    want_out=0
    for value in "$@"; do
      if (( want_out == 1 )); then out="$value"; want_out=0; continue; fi
      [[ "$value" == -o || "$value" == *o ]] && want_out=1
    done
    if [[ -n "$out" ]]; then
      if [[ "$out" == *SHASUMS256.txt ]]; then
        hash="$(printf 'node archive' | /usr/bin/sha256sum | /usr/bin/awk '{print $1}')"
        printf '%s  node-v24.21.0-linux-x64.tar.xz\\n' "$hash" > "$out"
      else
        printf 'node archive' > "$out"
      fi
    fi
    ;;
  df)
    printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n'
    printf '/dev/fake 40000000 1 %s 1%% /\\n' "\${FAKE_FREE_KIB:-30000000}"
    ;;
  findmnt)
    printf '%s' "\${FAKE_ROOT_SOURCE:-/dev/sda1}"
    exit "\${FAKE_FINDMNT_EXIT:-0}"
    ;;
  lvs)
    printf '%s' "\${FAKE_LVS:-}"
    exit "\${FAKE_LVS_EXIT:-0}"
    ;;
  dpkg)
    if [[ "\${1:-}" == --print-architecture ]]; then printf '%s\\n' "\${FAKE_ARCH:-amd64}"; fi
    if [[ "\${1:-}" == --purge && -f "$FAKE_LOG.broken" && " $* " == *" $(/bin/cat "$FAKE_LOG.broken") "* ]]; then
      /bin/rm -f "$FAKE_LOG.broken"
    fi
    if [[ "\${1:-}" == --configure && -f "$FAKE_LOG.broken" ]]; then exit 1; fi
    if [[ "\${1:-}" == --configure ]]; then
      if [[ -n "\${FAKE_DPKG_LOCK_TIMES:-}" ]]; then
        fake_lock_refusal dpkg-calls "$FAKE_DPKG_LOCK_TIMES" \
          'dpkg: error: dpkg frontend lock is locked by another process' 2
      fi
      [[ -z "\${FAKE_DPKG_ERROR:-}" ]] || printf '%b\\n' "$FAKE_DPKG_ERROR" >&2
      exit "\${FAKE_DPKG_EXIT:-0}"
    fi
    ;;
  dpkg-query)
    if [[ "$*" == *'Status-Status'* ]]; then
      if [[ -f "$FAKE_LOG.broken" ]]; then printf '%s half-configured\\n' "$(/bin/cat "$FAKE_LOG.broken")"; fi
      if [[ "$*" == *'binary:Package'* ]]; then
        for package in \${FAKE_INSTALLED_PACKAGES:-}; do printf '%s installed\\n' "$package"; done
      fi
      for package in ubuntu-desktop gnome-shell dbus-user-session dbus-x11 gnome-keyring snapd; do
        if [[ " \${FAKE_DESKTOP:-} \${FAKE_HEADLESS:-} " == *" $package "* ]]; then
          printf '%s installed\\n' "$package"
        fi
      done
    else
      if [[ -n "\${FAKE_APT_FAILED_PACKAGE:-}" && "\${!#}" == "$FAKE_APT_FAILED_PACKAGE" ]]; then
        printf 'dpkg-query: no packages found matching %s\\n' "$FAKE_APT_FAILED_PACKAGE" >&2
        exit 1
      fi
      printf '1.0'
    fi
    ;;
  getent)
    if [[ "\${1:-}" == passwd && -n "\${FAKE_ACCOUNT_HOME:-}" ]]; then
      printf 'devchain:x:1000:1000::%s:/bin/bash\\n' "$FAKE_ACCOUNT_HOME"
    fi
    ;;
  ip)
    printf '2: eth0    inet %s brd 192.168.1.255 scope global eth0\\n' "\${FAKE_IP:-192.168.1.20/24}"
    ;;
  npm)
    if [[ "\${1:-}" == --version ]]; then printf '10.0.0\\n'; fi
    ;;
  sha256sum)
    if [[ "\${1:-}" == -c ]]; then /bin/cat >/dev/null; else /usr/bin/sha256sum "$@"; fi
    ;;
  snap) printf 'Name Version Rev Tracking Publisher Notes\\n' ;;
  ss)
    if [[ -n "\${FAKE_BUSY_PORT:-}" ]]; then
      printf 'LISTEN 0 128 0.0.0.0:%s 0.0.0.0:*\\n' "$FAKE_BUSY_PORT"
    fi
    ;;
  syncthing)
    if [[ -z "\${HOME:-}" ]]; then printf '$HOME is not defined'; exit 1; fi
    printf 'syncthing v2.1.5 linux-amd64\\n'
    ;;

  systemctl)
    if [[ "\${1:-}" == is-enabled ]]; then
      [[ "\${FAKE_DISPLAY_MANAGER:-0}" == 1 ]]
    elif [[ "\${1:-}" == start ]]; then
      if [[ -f "$DEVCHAIN_HOST_INSTALL_ROOT/usr/share/devchain-host/manifest.json" ]]; then
        printf 'manifest-before-start=yes\\n' >> "$FAKE_LOG"
        if [[ "\${FAKE_NO_CERT:-0}" != 1 ]]; then
          /bin/mkdir -p "$DEVCHAIN_HOST_INSTALL_ROOT/etc/devchain-host/tls"
          printf 'fake certificate\\n' > "$DEVCHAIN_HOST_INSTALL_ROOT/etc/devchain-host/tls/cert.pem"
        fi
      else
        printf 'manifest-before-start=no\\n' >> "$FAKE_LOG"
        exit 1
      fi
    fi
    ;;
  openssl)
    [[ " $* " == *" -in $DEVCHAIN_HOST_INSTALL_ROOT/etc/devchain-host/tls/cert.pem "* && -f "$DEVCHAIN_HOST_INSTALL_ROOT/etc/devchain-host/tls/cert.pem" ]] || exit 1
    printf 'sha256 Fingerprint=%s\\n' "$FAKE_FINGERPRINT"
    ;;
  sysctl)
    if [[ "\${FAKE_SYSCTL_EXIT:-0}" != 0 ]]; then
      printf 'sysctl: permission denied on key "fs.inotify.max_user_watches"\\n' >&2
      exit "$FAKE_SYSCTL_EXIT"
    fi
    ;;
  systemd-detect-virt)
    # the real command prints "none" and exits 1 for --container on a VM
    if [[ "\${1:-}" == --container ]]; then
      printf '%s\\n' "\${FAKE_CONTAINER:-none}"
      [[ "\${FAKE_CONTAINER:-none}" != none ]]
    else
      printf '%s\\n' "\${FAKE_VIRT:-qemu}"
    fi
    ;;
  timeout)
    shift 2
    if [[ " $* " != *' -s '* && -n "\${FAKE_TIMEOUT_PACKAGE:-}" && " $* " == *" $FAKE_TIMEOUT_PACKAGE "* ]]; then exit 124; fi
    if [[ "$1" == apt-get && -n "\${FAKE_TOOL_STALL_SECONDS:-}" ]]; then /bin/sleep "$FAKE_TOOL_STALL_SECONDS"; exit 124; fi
    "$@"
    exit "$?"
    ;;
  ufw) printf 'Status: %s\\n' "\${FAKE_UFW_STATUS:-inactive}" ;;
esac
`;

const FAKE_FINGERPRINT = Array.from({ length: 32 }, (_, index) =>
  index.toString(16).padStart(2, '0').toUpperCase(),
).join(':');

const REAL_COMMANDS = [
  'awk',
  'base64',
  'cat',
  'chmod',
  'grep',
  'install',
  'mkdir',
  'mktemp',
  'rm',
  'sed',
  'sleep',
  'tr',
];

const FAKE_COMMANDS = [
  'apt-cache',
  'apt-get',
  'curl',
  'df',
  'findmnt',
  'lvs',
  'dpkg',
  'dpkg-query',
  'getent',
  'id',
  'ip',
  'npm',
  'openssl',
  'sha256sum',
  'snap',
  'ss',
  'sudo',
  'syncthing',
  'sysctl',
  'systemctl',
  'systemd-detect-virt',
  'systemd-run',
  'tar',
  'timeout',
  'useradd',
  'ufw',
  'visudo',
];

describe('host install block', () => {
  let directory: string;
  let root: string;
  let fakeBin: string;
  let logPath: string;

  const options = (overrides: Partial<HostInstallBlockOptions> = {}): HostInstallBlockOptions => ({
    pins: {
      nodeVersion: '24.21.0',
      syncthingVersion: '2.1.5',
      npmRegistry: 'https://registry.npmjs.org/',
      bootstrap: {
        package: '@devchain/host-bootstrap',
        version: '0.1.0',
        sha256: createHash('sha256').update(ARCHIVE).digest('hex'),
      },
      aptPackages: [
        'qemu-guest-agent',
        'tmux',
        'git',
        'curl',
        'ca-certificates',
        'xz-utils',
        'build-essential',
        'python3',
      ],
    },
    bootstrapTgzBase64: ARCHIVE.toString('base64'),
    bootstrapUnit: '[Service]\nEnvironment=DEVCHAIN_BOOTSTRAP_PORT=3000\n',
    sysctlConfig: 'fs.inotify.max_user_watches=1048576\n',
    aptPreference: 'Package: dbus-user-session\nPin-Priority: -1\n',
    minDiskGib: 8,
    homePort: 3001,
    imageVersion: '0.1.0',
    homeUser: 'devchain',
    homePath: '/home/devchain',
    devchainVersion: '1.2.3',
    ...overrides,
  });

  function writeRoot(path: string, content: string): void {
    const target = join(root, path.replace(/^\//, ''));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  function run(
    input: Partial<HostInstallBlockOptions> = {},
    env: Record<string, string | undefined> = {},
  ): ReturnType<typeof spawnSync> {
    return spawnSync('/bin/bash', ['-s'], {
      input: generateHostInstallBlock(options(input)),
      encoding: 'utf8',
      env: {
        ...process.env,
        // a developer's LC_ALL=C would hide a missing override in the block
        LC_ALL: undefined,
        DEVCHAIN_HOST_INSTALL_ROOT: root,
        DEVCHAIN_HOST_INSTALL_PATH: fakeBin,
        DEVCHAIN_HOST_INSTALL_EUID: '0',
        FAKE_LOG: logPath,
        FAKE_FINGERPRINT,
        ...env,
      },
    });
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'devchain-host-install-'));
    root = join(directory, 'root');
    fakeBin = join(directory, 'bin');
    logPath = join(directory, 'commands.log');
    mkdirSync(root);
    mkdirSync(fakeBin);
    writeFileSync(logPath, '');
    writeRoot('/proc/1/comm', 'systemd\n');
    writeRoot('/proc/meminfo', 'MemTotal:       4194304 kB\n');
    writeRoot('/proc/cpuinfo', cpuInfo(CPU_FLAGS.host));
    writeRoot('/etc/os-release', 'ID=ubuntu\nVERSION_ID="24.04"\n');
    mkdirSync(join(root, 'etc/sudoers.d'), { recursive: true });

    const dispatcher = join(fakeBin, '_fake');
    writeFileSync(dispatcher, FAKE_COMMAND);
    chmodSync(dispatcher, 0o755);
    for (const name of FAKE_COMMANDS) symlinkSync(dispatcher, join(fakeBin, name));
    for (const name of REAL_COMMANDS) symlinkSync(join('/usr/bin', name), join(fakeBin, name));
    // Node is not always in /usr/bin (nvm, /usr/local/bin): link the one running the tests.
    symlinkSync(process.execPath, join(fakeBin, 'node'));
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('is valid bash, uses return-based failures, and renders check mode explicitly', () => {
    const block = generateHostInstallBlock(options({ checkOnly: true }));
    const syntax = spawnSync('/bin/bash', ['-n'], { input: block, encoding: 'utf8' });

    expect(syntax.status).toBe(0);
    expect(syntax.stderr).toBe('');
    expect(block).not.toMatch(/^\s*exit\b/m);
    expect(block.trimEnd().endsWith('devchain_host_install --check')).toBe(true);
  });

  // The block travels as an SFTP-uploaded script, not as an argv command, so the cap is a
  // bloat tripwire for the block's own text around a fixed 16 KiB payload.
  it('stays below 50 KiB with a packed bootstrap-sized payload', () => {
    const archive = Buffer.alloc(16 * 1024, 1);
    const block = generateHostInstallBlock(
      options({
        pins: {
          ...options().pins,
          bootstrap: {
            ...options().pins.bootstrap,
            sha256: createHash('sha256').update(archive).digest('hex'),
          },
        },
        bootstrapTgzBase64: archive.toString('base64'),
        bootstrapUnit: readFileSync(
          join(__dirname, '../../../../../host-bootstrap/systemd/devchain-bootstrap.service'),
          'utf8',
        ),
        sysctlConfig: readFileSync(
          join(__dirname, '../../../../../host-image/files/60-devchain-inotify.conf'),
          'utf8',
        ),
        aptPreference: readFileSync(
          join(__dirname, '../../../../../host-image/files/devchain-no-session-bus.pref'),
          'utf8',
        ),
      }),
    );

    expect(Buffer.byteLength(block)).toBeLessThan(50 * 1024);
  });

  // Running the generated shell against fixtures verifies refusal before mutation without a VM.
  it.each(['x86-64-v2-AES', 'kvm64'] as const)(
    'refuses %s CPU flags before installation',
    (model) => {
      const flags = CPU_FLAGS[model];
      writeRoot('/proc/cpuinfo', cpuInfo(flags));
      const result = run();
      const missing = REQUIRED_FLAGS.filter((flag) => !flags.split(' ').includes(flag));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`The VM CPU lacks ${missing.join(' ')}.`);
      expect(result.stderr).toContain('Set the VM CPU type to host');
      expect(result.stderr).toContain('then shut down and start the VM');
      expect(readFileSync(logPath, 'utf8')).not.toContain('dpkg\t--configure -a');
      expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(false);
    },
  );

  it.each([1, 2])('accepts host CPU flags with %i processors', (count) => {
    writeRoot('/proc/cpuinfo', cpuInfo(CPU_FLAGS.host, count));
    const result = run({ checkOnly: true });
    expect(result.status).toBe(0);
    if (count === 1) {
      expect(result.stderr).toContain(
        'WARNING: The VM has 1 vCPU. 2 or more are recommended for agent sessions.',
      );
    } else {
      expect(result.stderr).not.toContain('vCPU');
    }
  });

  it.each(['200', '404', '503', '000'])('checks the registry version response %s', (status) => {
    const result = run(
      {},
      { FAKE_VERSION_STATUS: status, FAKE_VERSION_EXIT: status === '000' ? '28' : '0' },
    );
    expect(result.status).toBe(status === '200' ? 0 : 1);
    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain(
      'curl\t-sS -o /dev/null -w %{http_code} --max-time 10 https://registry.npmjs.org/devchain-cli/1.2.3',
    );
    if (status === '404') {
      expect(result.stderr).toContain('has no devchain-cli 1.2.3');
      expect(result.stderr).toContain('HOST_NPM_REGISTRY');
    } else if (status !== '200') {
      expect(result.stderr).toContain(
        `Could not verify devchain-cli 1.2.3 at https://registry.npmjs.org (answered ${status}).`,
      );
      expect(result.stderr).not.toContain('Publish it there');
    }
    if (status !== '200') expect(log).not.toContain('dpkg\t--configure -a');
  });

  it.each([
    ['unreachable', { FAKE_REACH_FAIL: 'npm.corp.example' }],
    ['404', { FAKE_VERSION_STATUS: '404' }],
    ['503', { FAKE_VERSION_STATUS: '503' }],
  ])('names a registry with credentials by its origin only when it is %s', (_case, env) => {
    const npmRegistry = 'https://bot:s3cr3t-token@npm.corp.example/';
    const result = run({ pins: { ...options().pins, npmRegistry } }, env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('https://npm.corp.example');
    expect(`${result.stdout}${result.stderr}`).not.toContain('s3cr3t-token');
    expect(readFileSync(logPath, 'utf8')).toContain(npmRegistry);
  });

  it('reports found memory and free disk values', () => {
    writeRoot('/proc/meminfo', 'MemTotal: 2097152 kB\n');
    const result = run({ checkOnly: true }, { FAKE_FREE_KIB: '3145728' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('found 2048 MiB.');
    expect(result.stderr).toContain('found 3 GiB free.');
  });

  it.each(['15.00', '1.00', '<15.50', '<1.00', '0.50', ''])(
    'adds an LVM hint only for available VG space (%s)',
    (free) => {
      const result = run(
        { checkOnly: true },
        {
          FAKE_FREE_KIB: '3145728',
          FAKE_ROOT_SOURCE: '/dev/mapper/ubuntu--vg-ubuntu--lv',
          FAKE_LVS: free ? `  /dev/ubuntu-vg/ubuntu-lv ubuntu-vg ${free}` : '',
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('found 3 GiB free.');
      if (Number(free.replace('<', '')) >= 1 && free !== '<1.00') {
        expect(result.stderr).toContain(`Volume group ubuntu-vg has ${free} GiB unused.`);
        expect(result.stderr).toContain(
          'Run: sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv',
        );
      } else {
        expect(result.stderr).not.toContain('lvextend');
      }
    },
  );

  it.each(['findmnt', 'lvs'])('keeps the disk error when %s is unavailable', (tool) => {
    unlinkSync(join(fakeBin, tool));
    const result = run({ checkOnly: true }, { FAKE_FREE_KIB: '3145728' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('found 3 GiB free.');
    expect(result.stderr).not.toContain('lvextend');
    expect(result.stderr).not.toContain('command not found');
  });

  it.each(['FAKE_FINDMNT_EXIT', 'FAKE_LVS_EXIT'])('keeps the disk error when %s fails', (key) => {
    const result = run({ checkOnly: true }, { FAKE_FREE_KIB: '3145728', [key]: '5' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('found 3 GiB free.');
    expect(result.stderr).not.toContain('lvextend');
  });

  it('records the syncthing version when the detached environment has no HOME', () => {
    const result = run({}, { HOME: undefined });
    expect(result.status).toBe(0);
    const manifest = JSON.parse(
      readFileSync(join(root, 'usr/share/devchain-host/manifest.json'), 'utf8'),
    );
    expect(manifest.syncthingCli).toBe('syncthing v2.1.5 linux-amd64');
  });

  it('runs every pre-validation, reports all failures, and changes no install target in check mode', () => {
    writeRoot('/proc/1/comm', 'init\n');
    writeRoot('/etc/os-release', 'ID=fedora\nVERSION_ID="42"\n');
    const result = run(
      { checkOnly: true },
      {
        DEVCHAIN_HOST_INSTALL_EUID: '1000',
        FAKE_ARCH: 'arm64',
        FAKE_DESKTOP: 'gnome-shell',
        FAKE_FREE_KIB: '10',
        FAKE_BUSY_PORT: '3000',
        FAKE_REACH_FAIL: 'nodejs.org',
        FAKE_HEADLESS: 'gnome-keyring',
        FAKE_PURGE_PREVIEW: 'Remv sudo [1.0]',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('run with sudo');
    expect(result.stderr).toContain('systemd must be PID 1');
    expect(result.stderr).toContain('Only Ubuntu');
    expect(result.stderr).toContain('architecture must be amd64');
    expect(result.stderr).toContain('Desktop packages are installed');
    expect(result.stderr).toContain('free space');
    expect(result.stderr).toContain('TCP port 3000');
    expect(result.stderr).toContain('Cannot reach https://nodejs.org/');
    expect(result.stderr).toContain('headless purge would remove');
    expect(result.stderr).toMatch(/Pre-validation found \d+ problem/);
    expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(false);
    expect(existsSync(join(root, 'etc/sysctl.d/60-devchain-inotify.conf'))).toBe(false);
    expect(readFileSync(logPath, 'utf8')).not.toContain('dpkg\t--configure -a');
  });

  it.each([
    ['root', () => ({ env: { DEVCHAIN_HOST_INSTALL_EUID: '1000' }, message: 'run with sudo' })],
    [
      'systemd PID 1',
      () => {
        writeRoot('/proc/1/comm', 'init\n');
        return { message: 'systemd must be PID 1' };
      },
    ],
    [
      'supported OS',
      () => {
        writeRoot('/etc/os-release', 'ID=debian\nVERSION_ID="11"\n');
        return { message: 'Debian 12 or newer' };
      },
    ],
    ['amd64', () => ({ env: { FAKE_ARCH: 'arm64' }, message: 'architecture must be amd64' })],
    [
      'no display manager',
      () => ({ env: { FAKE_DISPLAY_MANAGER: '1' }, message: 'display manager is enabled' }),
    ],
    [
      'no desktop packages',
      () => ({
        env: { FAKE_DESKTOP: 'ubuntu-desktop' },
        message: 'Desktop packages are installed',
      }),
    ],
    [
      'memory floor',
      () => {
        writeRoot('/proc/meminfo', 'MemTotal:       3000000 kB\n');
        return { message: '3584 MiB of memory' };
      },
    ],
    ['free disk', () => ({ env: { FAKE_FREE_KIB: '1000' }, message: 'free space' })],
    ['bootstrap port', () => ({ env: { FAKE_BUSY_PORT: '3000' }, message: 'TCP port 3000' })],
    ['home port', () => ({ env: { FAKE_BUSY_PORT: '3001' }, message: 'TCP port 3001' })],
    [
      'sudoers directory',
      () => {
        rmSync(join(root, 'etc/sudoers.d'), { recursive: true });
        return { message: '/etc/sudoers.d is missing' };
      },
    ],
    [
      'embedded archive digest',
      () => ({
        input: { bootstrapTgzBase64: Buffer.from('damaged').toString('base64') },
        message: 'archive is damaged',
      }),
    ],
  ])('refuses a failed %s check', (_name, arrange) => {
    const scenario = arrange() as {
      input?: Partial<HostInstallBlockOptions>;
      env?: Record<string, string>;
      message: string;
    };
    const result = run({ checkOnly: true, ...scenario.input }, scenario.env);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(scenario.message);
  });

  it('fails without printing an address when the bootstrap started without its certificate', () => {
    const result = run({}, { FAKE_NO_CERT: '1' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'The bootstrap started without its certificate /etc/devchain-host/tls/cert.pem.',
    );
    expect(result.stdout).not.toContain('bootstrap is ready');
  });

  it('explains an unclaimed install when the bootstrap port is busy', () => {
    writeRoot(
      '/usr/share/devchain-host/manifest.json',
      '{"install":{"method":"devchain-host-install"}}\n',
    );
    writeRoot('/etc/devchain-host/tls/cert.pem', 'certificate\n');
    const result = run({ checkOnly: true }, { FAKE_BUSY_PORT: '3000' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "DevChain is already installed on this VM but not claimed. Choose “Set up a new VM” on the Cloud page and enter this VM's address to claim it.",
    );
    expect(result.stderr).toContain(
      'print it with: openssl x509 -in /etc/devchain-host/tls/cert.pem -noout -fingerprint -sha256',
    );
    expect(result.stderr).not.toContain('TCP port 3000 is already listening.');
  });

  it('asks to stop an older installer that has no certificate', () => {
    writeRoot(
      '/usr/share/devchain-host/manifest.json',
      '{"install":{"method":"devchain-host-install"}}\n',
    );
    const result = run({ checkOnly: true }, { FAKE_BUSY_PORT: '3000' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'An older DevChain installer is running on this VM. Stop it with: sudo systemctl disable --now devchain-bootstrap.service. Then run this install again.',
    );
    expect(result.stderr).not.toContain('fingerprint');
  });

  it('keeps the plain busy-port error when the VM is claimed or another port is busy', () => {
    writeRoot(
      '/usr/share/devchain-host/manifest.json',
      '{"install":{"method":"devchain-host-install"}}\n',
    );

    writeRoot('/etc/devchain-host/claim.json', '{}\n');
    const claimed = run({ checkOnly: true }, { FAKE_BUSY_PORT: '3000' });
    expect(claimed.stderr).toContain('already a claimed');
    expect(claimed.stderr).toContain('TCP port 3000 is already listening.');
    expect(claimed.stderr).not.toContain('not claimed');

    rmSync(join(root, 'etc/devchain-host/claim.json'));
    const homePort = run({ checkOnly: true }, { FAKE_BUSY_PORT: '3001' });
    expect(homePort.stderr).toContain('TCP port 3001 is already listening.');
    expect(homePort.stderr).not.toContain('not claimed');
  });

  it('prints no container warning on a VM', () => {
    const result = run({ checkOnly: true });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('container');
  });

  it('warns once in a container whose inotify limit is below the sysctl target', () => {
    writeRoot('/proc/sys/fs/inotify/max_user_watches', '8192\n');
    const result = run({ checkOnly: true }, { FAKE_CONTAINER: 'lxc' });
    expect(result.status).toBe(0);
    const warnings = result.stderr.toString().match(/^WARNING: .*$/gm) ?? [];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('lxc container');
    expect(warnings[0]).toContain('tested on VMs');
    expect(warnings[0]).toContain('up to 1 hour');
    expect(warnings[0]).toContain('sudo sysctl -w fs.inotify.max_user_watches=1048576');
    expect(warnings[0]).toContain('/etc/sysctl.d');
  });

  it('does not mention file sync lag in a container whose inotify limit is high enough', () => {
    writeRoot('/proc/sys/fs/inotify/max_user_watches', '1048576\n');
    const result = run({ checkOnly: true }, { FAKE_CONTAINER: 'lxc' });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('tested on VMs');
    expect(result.stderr).not.toContain('1 hour');
  });

  it('finishes the install with a warning when the sysctl file cannot be applied', () => {
    const result = run({}, { FAKE_SYSCTL_EXIT: '255' });
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/^WARNING: The inotify limit could not be applied/m);
    expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(true);
  });

  it('passes pre-validation on a PATH without xz', () => {
    expect(existsSync(join(fakeBin, 'xz'))).toBe(false);
    const result = run({ checkOnly: true });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('xz');
  });

  it('installs the apt candidate silently when it is the pinned 2.x version', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('Syncthing');
    expect(readFileSync(logPath, 'utf8')).toContain(
      'install -y --no-install-recommends syncthing=2.1.5',
    );
  });

  it('installs a newer 2.x candidate and warns with both versions', () => {
    const result = run({}, { FAKE_SYNCTHING_CANDIDATE: '2.1.7' });
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/^WARNING: .*2\.1\.7.*2\.1\.5/m);
    expect(readFileSync(logPath, 'utf8')).toContain('syncthing=2.1.7');
  });

  it.each([
    ['a 1.x candidate', '1.29.5'],
    ['no candidate', ''],
  ])('stops with a stable-v2 error and installs no Syncthing for %s', (_label, candidate) => {
    const result = run({}, { FAKE_SYNCTHING_CANDIDATE: candidate });
    expect(result.status).toBe(1);
    expect(result.stderr.toString().match(/^ERROR: .*$/gm)).toEqual([
      expect.stringMatching(/apt\.syncthing\.net.*stable-v2/),
    ]);
    expect(readFileSync(logPath, 'utf8')).not.toContain('syncthing=');
  });

  it('reports every missing required tool in one check', () => {
    const tools = [
      'curl',
      'apt-get',
      'dpkg',
      'tar',
      'systemctl',
      'systemd-run',
      'ss',
      'useradd',
      'visudo',
      'getent',
      'id',
      'sudo',
    ];
    for (const tool of tools) unlinkSync(join(fakeBin, tool));
    const result = run({ checkOnly: true });
    expect(result.status).toBe(1);
    for (const tool of tools)
      expect(result.stderr).toContain(`Required command is missing: ${tool}`);
  });

  it.each([
    'nodejs.org',
    'syncthing.net',
    'apt.syncthing.net',
    'registry.npmjs.org',
    'antigravity.google',
  ])('refuses when %s is unreachable', (host) => {
    const result = run({ checkOnly: true }, { FAKE_REACH_FAIL: host });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Cannot reach');
    expect(result.stderr).toContain(host);
  });

  it.each([
    'openssh-server',
    'sudo',
    'systemd',
    'dbus',
    'netplan.io',
    'systemd-networkd',
    'ifupdown',
  ])('refuses when the headless purge would remove %s', (packageName) => {
    const result = run(
      { checkOnly: true },
      { FAKE_HEADLESS: 'gnome-keyring', FAKE_PURGE_PREVIEW: `Remv ${packageName} [1.0]` },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('headless purge would remove');
  });

  it('refuses an Ubuntu release below 22.04', () => {
    writeRoot('/etc/os-release', 'ID=ubuntu\nVERSION_ID="20.04"\n');

    const result = run({ checkOnly: true });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Ubuntu 22.04 or newer');
  });

  it('prints every warning without turning warnings into refusals', () => {
    writeRoot('/etc/os-release', 'ID=ubuntu\nVERSION_ID="25.10"\n');
    const result = run(
      { checkOnly: true },
      {
        FAKE_IP: '203.0.113.8/24',
        FAKE_UFW_STATUS: 'active',
        FAKE_ACCOUNT_HOME: '/home/devchain',
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('not an LTS release');
    expect(result.stderr).toContain('address 203.0.113.8 is public');
    expect(result.stderr).toContain('ufw is active');
    expect(result.stderr).toContain('claim reuses it and grants passwordless sudo');
  });

  it('accepts Debian 12 with its integer VERSION_ID', () => {
    writeRoot('/etc/os-release', 'ID=debian\nVERSION_ID="12"\n');

    const result = run({ checkOnly: true });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('warns when the requested account has a different home', () => {
    const result = run({ checkOnly: true }, { FAKE_ACCOUNT_HOME: '/srv/elsewhere' });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('choose another user or home in Set up VM');
  });

  it('installs in order, writes the full manifest before start, and safely reruns partial state', () => {
    writeRoot('/etc/systemd/system/devchain-bootstrap.service', 'partial unit\n');
    writeRoot('/usr/share/devchain-host/manifest.json', '{"install":{"method":"partial"}}\n');
    mkdirSync(join(root, 'opt/devchain-host'), { recursive: true });

    const first = run();
    expect(first.status).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toContain('https://192.168.1.20:3000');
    expect(first.stdout).toContain(`Certificate fingerprint (SHA-256): ${FAKE_FINGERPRINT}\n`);
    expect(first.stdout).toContain(
      'In Cloud, choose Set up a new VM, enter this address, and paste this fingerprint.',
    );

    const manifestPath = join(root, 'usr/share/devchain-host/manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      imageVersion: '0.1.0',
      arch: 'amd64',
      base: { name: 'ubuntu-24.04-installed' },
      npmRegistry: 'https://registry.npmjs.org/',
      bootstrap: { package: '@devchain/host-bootstrap', version: '0.1.0' },
      runtimes: { npm: '10.0.0' },
      install: { method: 'devchain-host-install', devchainVersion: '1.2.3' },
    });
    expect((manifest.packages as Record<string, string>)['qemu-guest-agent']).toBe('1.0');
    expect(
      readFileSync(join(root, 'etc/systemd/system/devchain-bootstrap.service'), 'utf8'),
    ).toContain('DEVCHAIN_BOOTSTRAP_PORT=3000');
    expect(readFileSync(join(root, 'etc/sysctl.d/60-devchain-inotify.conf'), 'utf8')).toContain(
      'max_user_watches',
    );
    expect(
      readFileSync(join(root, 'etc/apt/preferences.d/devchain-no-session-bus.pref'), 'utf8'),
    ).toContain('Pin-Priority');

    const log = readFileSync(logPath, 'utf8');
    expect(log).toContain('manifest-before-start=yes');
    expect(log).toContain('systemctl\tdaemon-reload');
    expect(log).toContain('systemctl\tenable devchain-bootstrap.service');
    expect(log).toContain(`sysctl\t-p ${root}/etc/sysctl.d/60-devchain-inotify.conf`);
    const configure = log.indexOf('dpkg\t--configure -a');
    const firstMutatingApt = log.indexOf('apt-get\t-o DPkg::Lock::Timeout=600 update');
    expect(configure).toBeGreaterThanOrEqual(0);
    expect(firstMutatingApt).toBeGreaterThan(configure);
    for (const line of log.split('\n').filter((entry) => entry.startsWith('apt-get\t'))) {
      expect(line).toContain('-o DPkg::Lock::Timeout=600');
    }

    const second = run();
    expect(second.status).toBe(0);
    expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toMatchObject({
      install: { method: 'devchain-host-install' },
    });
  });

  // Running the generated Bash proves failures stay optional through manifest creation and startup.
  // Each row lists the real installs; a dry run precedes each of them.
  const failed = 'Skipped agent tool unknown-tool: package installation failed.';
  it.each([
    { name: 'a successful group', env: {}, installs: ['unknown-tool screen'] },
    {
      name: 'an unknown tool',
      env: { FAKE_APT_FAILED_PACKAGE: 'unknown-tool' },
      installs: ['screen'],
      warning: failed,
    },
    {
      name: 'a tool timeout',
      env: { FAKE_TIMEOUT_PACKAGE: 'unknown-tool' },
      installs: ['unknown-tool screen', 'unknown-tool', 'screen'],
      warning: failed,
    },
    // apt refuses every later install while a package stays unconfigured, so screen installs only
    // after the purge
    {
      name: 'a tool that stays unconfigured',
      env: { FAKE_BROKEN_TOOL: 'unknown-tool' },
      installs: ['unknown-tool screen', 'unknown-tool', 'screen'],
      warning: failed,
      purged: true,
    },
    // A failed upgrade of a package that installed packages depend on could not be purged again.
    {
      name: 'a tool that would upgrade an installed package',
      env: { FAKE_UPGRADE_TOOL: 'unknown-tool' },
      installs: ['screen'],
      warning: 'Skipped agent tool unknown-tool: it would change the installed packages libshared.',
    },
    {
      name: 'an installed tool',
      env: { FAKE_INSTALLED_PACKAGES: 'screen' },
      installs: ['unknown-tool'],
    },
  ])(
    'completes the install with $name and records only required packages',
    ({ env, installs, warning, purged }) => {
      const pins = { ...options().pins, toolPackages: ['unknown-tool', 'screen'] };
      const result = run({ pins }, env);

      expect(result.status).toBe(0);
      if (warning) {
        expect(result.stderr).toContain(`WARNING: ${warning}`);
        expect(result.stderr).not.toContain('Skipped agent tool screen:');
      } else {
        expect(result.stderr).toBe('');
      }
      const manifest = JSON.parse(
        readFileSync(join(root, 'usr/share/devchain-host/manifest.json'), 'utf8'),
      ) as { packages: Record<string, string> };
      expect(Object.keys(manifest.packages).sort()).toEqual(
        [...pins.aptPackages, 'syncthing'].sort(),
      );
      const log = readFileSync(logPath, 'utf8');
      expect(log).toContain('manifest-before-start=yes');
      expect(log).toContain('systemctl\tstart devchain-bootstrap.service');
      const real =
        /^timeout\t--kill-after=5s \d+s apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends --no-remove (.+)$/gm;
      expect([...log.matchAll(real)].map((match) => match[1])).toEqual(installs);
      expect(log.includes('dpkg\t--purge --force-remove-reinstreq unknown-tool')).toBe(!!purged);
      expect(existsSync(`${logPath}.broken`)).toBe(false);
    },
  );

  it('skips the remaining tools when the agent tools budget runs out', () => {
    const pins = { ...options().pins, toolPackages: ['slow-a', 'slow-b', 'slow-c'] };
    const result = run({ pins }, { DEVCHAIN_TOOLS_TIMEOUT: '1', FAKE_TOOL_STALL_SECONDS: '1' });

    expect(result.status).toBe(0);
    for (const name of pins.toolPackages)
      expect(result.stderr).toContain(
        `WARNING: Skipped agent tool ${name}: the agent tools time budget ran out.`,
      );
    const log = readFileSync(logPath, 'utf8');
    // The 180-second group limit is capped by the 1-second budget, and no single retry starts.
    expect(log.match(/^timeout\t--kill-after=5s \S+ apt-get/gm)).toEqual([
      'timeout\t--kill-after=5s 1s apt-get',
    ]);
    expect(log).toContain('manifest-before-start=yes');
  });

  it('stops before the manifest and bootstrap start when a required package is missing', () => {
    const result = run({}, { FAKE_APT_FAILED_PACKAGE: 'tmux' });

    expect(result.status).toBe(100);
    expect(result.stderr).toContain('Unable to locate package tmux');
    expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(false);
    expect(readFileSync(logPath, 'utf8')).not.toContain('systemctl\tstart');
  });

  it('warns on failed package index updates and lets required installs decide', () => {
    const result = run({}, { FAKE_APT_UPDATE_EXIT: '100' });

    expect(result.status).toBe(0);
    expect(result.stderr.toString().match(/WARNING: apt-get update failed/g)).toHaveLength(2);
    expect(readFileSync(logPath, 'utf8')).toContain('manifest-before-start=yes');
  });

  const lockCases = [
    {
      lock: 'dpkg',
      env: 'FAKE_DPKG_LOCK_TIMES',
      command: /^dpkg\t--configure -a$/gm,
      runs: 3,
      // a busy dpkg lock stops the install before any package work
      exhausted: { status: 1, runs: 1, completes: false },
    },
    {
      lock: 'apt lists',
      env: 'FAKE_APT_LOCK_TIMES',
      command: /^apt-get\t-o DPkg::Lock::Timeout=600 update$/gm,
      // two refusals, then the success, then the update for the Syncthing list
      runs: 4,
      // a busy lists lock only skips the update, so the required installs decide
      exhausted: { status: 0, runs: 2, completes: true },
    },
  ];

  it.each(lockCases)(
    'waits for the $lock lock and continues once it is released',
    ({ env, command, runs }) => {
      const result = run({}, { [env]: '2', DEVCHAIN_PACKAGE_LOCK_RETRY_SECONDS: '0' });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(readFileSync(logPath, 'utf8').match(command)).toHaveLength(runs);
      expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(true);
    },
  );

  it.each(lockCases)(
    'reports the $lock lock after the whole budget',
    ({ lock, env, command, exhausted }) => {
      const result = run({}, { [env]: '999999', DEVCHAIN_PACKAGE_LOCK_TIMEOUT: '0' });

      expect(result.status).toBe(exhausted.status);
      expect(result.stderr).toContain(
        `The ${lock} lock stayed busy for 10 minutes (probably automatic updates). Wait for them to finish, then press Retry.`,
      );
      const log = readFileSync(logPath, 'utf8');
      expect(log.match(command)).toHaveLength(exhausted.runs);
      if (exhausted.completes) {
        expect(result.stderr).toContain('WARNING: apt-get update failed;');
        expect(log).toContain('manifest-before-start=yes');
      } else {
        expect(log).not.toContain('install -y');
      }
      expect(existsSync(join(root, 'usr/share/devchain-host/manifest.json'))).toBe(
        exhausted.completes,
      );
    },
  );

  describe('failure reporting', () => {
    const lastLine = (text: unknown): string => String(text).trimEnd().split('\n').at(-1) ?? '';

    it('prints the start marker on install runs, not on check runs', () => {
      expect(run().stdout).toContain(`${HOST_INSTALL_START_MARKER}\n`);
      expect(run({ checkOnly: true }).stdout).not.toContain(HOST_INSTALL_START_MARKER);
    });

    it('ends with the failed command when apt fails', () => {
      const result = run({}, { FAKE_APT_FAILED_PACKAGE: 'tmux' });

      expect(result.status).toBe(100);
      expect(result.stderr).toContain('E: Unable to locate package tmux');
      expect(lastLine(result.stderr)).toMatch(
        /^ERROR: Command failed with exit 100: apt-get .*install/,
      );
    });

    it('prints no repeated trap line when a wrapped command fails', () => {
      const result = run({}, { FAKE_DPKG_EXIT: '2', FAKE_DPKG_ERROR: 'dpkg: error: broken' });

      expect(result.status).toBe(2);
      expect(result.stderr).not.toContain('return "$status"');
    });

    it('names only the first line of a failed heredoc command', () => {
      unlinkSync(join(fakeBin, 'node'));
      writeFileSync(
        join(fakeBin, 'node'),
        '#!/bin/bash\nif [[ "$1" == --version ]]; then echo v24.21.0; else cat >/dev/null; exit 3; fi\n',
        { mode: 0o755 },
      );
      const result = run();

      expect(result.status).toBe(3);
      const trapLines = String(result.stderr).match(/^ERROR: Command failed with exit 3: .*$/gm);
      expect(trapLines).toEqual([expect.stringMatching(/node - /)]);
      expect(lastLine(result.stderr)).toMatch(/^ERROR: Command failed with exit 3: node - /);
    });
  });

  it('fails at once when dpkg fails for a reason other than the lock', () => {
    const result = run(
      {},
      { FAKE_DPKG_EXIT: '2', FAKE_DPKG_ERROR: 'dpkg: error: processing package broken-package' },
    );

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('dpkg: error: processing package broken-package');
    expect(result.stderr).not.toContain('stayed busy');
    expect(readFileSync(logPath, 'utf8').match(/^dpkg\t--configure -a$/gm)).toHaveLength(1);
  });

  it.each([
    ['vmware', 'open-vm-tools'],
    ['docker', null],
  ])('selects the guest tools for %s', (virtualization, guestPackage) => {
    const result = run({}, { FAKE_VIRT: virtualization });

    expect(result.status).toBe(0);
    const manifest = JSON.parse(
      readFileSync(join(root, 'usr/share/devchain-host/manifest.json'), 'utf8'),
    ) as { packages: Record<string, string> };
    if (guestPackage) {
      expect(manifest.packages[guestPackage]).toBe('1.0');
    } else {
      expect(manifest.packages).not.toHaveProperty('qemu-guest-agent');
      expect(manifest.packages).not.toHaveProperty('open-vm-tools');
    }
  });

  it('refuses claimed and image hosts while accepting an installer manifest', () => {
    writeRoot(
      '/usr/share/devchain-host/manifest.json',
      '{"install":{"method":"devchain-host-install"}}\n',
    );
    expect(run({ checkOnly: true }).status).toBe(0);

    writeRoot('/etc/devchain-host/claim.json', '{}\n');
    expect(run({ checkOnly: true }).stderr).toContain('already a claimed');
    rmSync(join(root, 'etc/devchain-host/claim.json'));

    writeRoot('/usr/share/devchain-host/manifest.json', '{"schemaVersion":1}\n');
    expect(run({ checkOnly: true }).stderr).toContain('created from a DevChain host image');
  });
});
