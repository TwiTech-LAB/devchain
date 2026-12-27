import type { CodeFile } from './code-reading.service';

export const CODE_TREE_MAX_ENTRIES = 300;

const ENTRY_FILE_PATHS = new Set(['AGENTS.md', 'CLAUDE.md', 'docs/AGENTS.md', 'docs/README.md']);
const MANIFEST_NAMES = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'deno.json',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Pipfile',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'CMakeLists.txt',
  'Makefile',
  'Dockerfile',
]);

interface TreeFolder {
  folders: Map<string, TreeFolder>;
  files: Map<string, number>;
  count: number;
}

export interface CodeTree {
  /** One line for each entry, in display order, indented two spaces for each level. */
  lines: string[];
  /** The deepest level shown; deeper levels are collapsed into folder counts. */
  depth: number;
  /** True when entries of the requested depth are collapsed into folder counts. */
  collapsed: boolean;
  /** The number of first-level entries that the entry cap left out of `lines`. */
  omitted: number;
}

function folder(): TreeFolder {
  return { folders: new Map(), files: new Map(), count: 0 };
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function countWithin(node: TreeFolder, depth: number): number {
  let total = node.folders.size + node.files.size;
  if (depth > 1) for (const child of node.folders.values()) total += countWithin(child, depth - 1);
  return total;
}

function render(node: TreeFolder, depth: number, level: number, lines: string[]): void {
  const indent = '  '.repeat(level);
  for (const name of [...node.folders.keys()].sort(byName)) {
    const child = node.folders.get(name)!;
    lines.push(`${indent}${name}/ (${child.count} ${child.count === 1 ? 'file' : 'files'})`);
    if (depth > 1) render(child, depth - 1, level + 1, lines);
  }
  for (const name of [...node.files.keys()].sort(byName)) {
    lines.push(`${indent}${name} (${node.files.get(name)} bytes)`);
  }
}

/**
 * The tree of `files` below `base` ('' is the root) down to `depth` levels. When the
 * requested depth holds more than the entry cap, the deepest levels that fit are shown;
 * if even the first level does not fit, its first entries are kept and the rest are counted.
 */
export function buildCodeTree(files: readonly CodeFile[], base: string, depth: number): CodeTree {
  const root = folder();
  const prefix = base === '' ? '' : `${base}/`;
  for (const { path, size } of files) {
    if (!path.startsWith(prefix)) continue;
    const segments = path.slice(prefix.length).split('/');
    const name = segments.pop()!;
    let node = root;
    node.count++;
    for (const segment of segments) {
      let child = node.folders.get(segment);
      if (!child) node.folders.set(segment, (child = folder()));
      child.count++;
      node = child;
    }
    node.files.set(name, size);
  }
  const requested = countWithin(root, depth);
  let shown = depth;
  let count = requested;
  while (shown > 1 && count > CODE_TREE_MAX_ENTRIES) count = countWithin(root, --shown);
  const lines: string[] = [];
  render(root, shown, 0, lines);
  // Only the first level can pass the cap here: each deeper level was collapsed before it.
  const kept = lines.slice(0, CODE_TREE_MAX_ENTRIES);
  return {
    lines: kept,
    depth: shown,
    // A level without entries is not a collapsed level: a flat folder has nothing below it.
    collapsed: count < requested,
    omitted: lines.length - kept.length,
  };
}

/** The README, agent guides and build manifests of the checkout root that are in `files`. */
export function findEntryFiles(files: readonly CodeFile[]): string[] {
  return files
    .map(({ path }) => path)
    .filter(
      (path) =>
        ENTRY_FILE_PATHS.has(path) ||
        (!path.includes('/') && (MANIFEST_NAMES.has(path) || /^readme(\.[^/]*)?$/i.test(path))),
    );
}
