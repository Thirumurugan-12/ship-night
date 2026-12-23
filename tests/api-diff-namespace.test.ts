import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkChanges } from '../src/api-diff/check.js';
import { compareApi, withChanges, type ApiDiff } from '../src/api-diff/compare.js';
import { extractApi, normalize } from '../src/api-diff/extract.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** pathe's real entry: everything from ./path, plus the same module as the default namespace export. */
const PATHE_INDEX = `export * from './path';
export * as default from './path';
`;

const BASENAME = `export function basename(input: string, extension?: string): string {
  const last = input.split('/').pop() ?? '';
  return extension && last.endsWith(extension) ? last.slice(0, -extension.length) : last;
}
`;
const DIRNAME = `export function dirname(input: string): string {
  return input.split('/').slice(0, -1).join('/') || '.';
}
`;
const EXTNAME = `export function extname(input: string): string {
  const index = input.lastIndexOf('.');
  return index === -1 ? '' : input.slice(index);
}
`;

/** A temp checkout (its own random directory, as Scout's are) with `src/index.ts` and `src/path.ts`. */
function checkout(path: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'ship-night-api-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'index.ts'), PATHE_INDEX);
  writeFileSync(join(dir, 'src', 'path.ts'), path);
  return dir;
}

/** The text diff, then the checker pass over its changed entries, as Scout runs them. */
function checkedDiff(beforePath: string, afterPath: string): ApiDiff {
  const beforeDir = checkout(beforePath);
  const afterDir = checkout(afterPath);
  const diff = compareApi(extractApi(beforeDir), extractApi(afterDir));
  if (diff.changed.length === 0) {
    return diff;
  }
  return withChanges(diff, checkChanges({ beforeDir, afterDir, entry: 'src/index.ts', changes: diff.changed }));
}

describe('namespace re-exports (the real pathe case)', () => {
  it('describes the namespace by its members, with no checkout path in the text', () => {
    const api = extractApi(checkout(BASENAME + DIRNAME));
    const namespace = api.find((entry) => entry.name === 'default');
    expect(namespace?.kind).toBe('namespace');
    expect(namespace?.signature).toBe(
      'namespace { basename: (string, string | undefined?) => string; dirname: (string) => string }',
    );
    expect(namespace?.signature).not.toContain('import(');
  });

  it('reports no change when only a comment changed, though each side lives in a different temp dir', () => {
    const diff = checkedDiff(BASENAME + DIRNAME, `/** Path helpers. */\n${BASENAME}// lint: tidy\n${DIRNAME}`);
    expect(diff).toEqual({ removed: [], added: [], changed: [], classification: 'none' });
  });

  it('carries the namespace members in structured form', () => {
    const namespace = extractApi(checkout(BASENAME + DIRNAME)).find((entry) => entry.name === 'default');
    expect(namespace?.members).toEqual([
      { name: 'basename', signature: '(string, string | undefined?) => string' },
      { name: 'dirname', signature: '(string) => string' },
    ]);
    expect(extractApi(checkout(BASENAME)).find((entry) => entry.name === 'basename')?.members).toBeUndefined();
  });

  it('treats an added function as a compatible namespace extension, and so as a feature', () => {
    // Consumers of the namespace can only read members that existed before, all still there unchanged.
    const diff = checkedDiff(BASENAME + DIRNAME, BASENAME + DIRNAME + EXTNAME);
    expect(diff.removed).toEqual([]);
    expect(diff.added.map((entry) => entry.name)).toEqual(['extname']);
    expect(diff.changed.map((change) => [change.name, change.compatible, change.extension, change.decidedBy])).toEqual([
      ['default', true, true, 'text'],
    ]);
    expect(diff.classification).toBe('feature');
  });

  it('treats a member change the checker proved compatible at top level as a compatible namespace change', () => {
    // The namespace's members are the top-level exports themselves (`export *` + `export * as default`).
    const DIRNAME_WITH_OPTION = DIRNAME.replace('(input: string)', '(input: string, separator?: string)');
    const diff = checkedDiff(BASENAME + DIRNAME, BASENAME + DIRNAME_WITH_OPTION);
    expect(diff.changed.map((change) => [change.name, change.compatible, change.decidedBy])).toEqual([
      ['default', true, 'checker'],
      ['dirname', true, 'checker'],
    ]);
    const namespace = diff.changed.find((change) => change.name === 'default');
    expect(namespace?.extension).toBe(false);
    expect(namespace?.reason).toBe('namespace members dirname proven compatible as top-level exports');
    expect(diff.classification).not.toBe('breaking');
  });

  it('accepts a member whose type became any, as the real pathe sep fix (unresolved node types)', () => {
    // pathe's temp checkouts have no node_modules, so `typeof path.sep` prints as `any`. Here
    // `node:path` would resolve through this repo's @types/node, so an uninstalled module stands in.
    const SEP = `export const sep = '/';\n`;
    const TYPED_SEP = `import type path from 'uninstalled-node-path-types';\nexport const sep: typeof path.sep = '/';\n`;
    const diff = checkedDiff(BASENAME + SEP, BASENAME + TYPED_SEP);
    const sep = diff.changed.find((change) => change.name === 'sep');
    expect(sep).toMatchObject({ compatible: true, decidedBy: 'checker' });
    expect(diff.changed.find((change) => change.name === 'default')).toMatchObject({
      compatible: true,
      extension: false,
      decidedBy: 'checker',
    });
    expect(diff.classification).toBe('none');
  });

  it('keeps the namespace breaking when the member change is incompatible at top level too', () => {
    const DIRNAME_NUMBER = DIRNAME.replace('(input: string)', '(input: number)');
    const diff = checkedDiff(BASENAME + DIRNAME, BASENAME + DIRNAME_NUMBER);
    expect(diff.changed.find((change) => change.name === 'dirname')).toMatchObject({ compatible: false, decidedBy: 'checker' });
    const namespace = diff.changed.find((change) => change.name === 'default');
    expect(namespace).toMatchObject({ compatible: false, extension: false, decidedBy: 'text' });
    expect(namespace?.reason).toContain('changed dirname');
    expect(diff.classification).toBe('breaking');
  });

  it('keeps the namespace breaking when a member also was removed, even if the rest is proven', () => {
    const DIRNAME_WITH_OPTION = DIRNAME.replace('(input: string)', '(input: string, separator?: string)');
    const diff = checkedDiff(BASENAME + DIRNAME, DIRNAME_WITH_OPTION);
    expect(diff.changed.find((change) => change.name === 'default')).toMatchObject({ compatible: false, decidedBy: 'text' });
    expect(diff.classification).toBe('breaking');
  });

  it('reports a removed function as removed and as an incompatible namespace change', () => {
    const diff = checkedDiff(BASENAME + DIRNAME, BASENAME);
    expect(diff.removed.map((entry) => entry.name)).toEqual(['dirname']);
    expect(diff.changed.map((change) => [change.name, change.compatible])).toEqual([['default', false]]);
    expect(diff.changed[0]?.reason).toContain('removed dirname');
    expect(diff.classification).toBe('breaking');
  });
});

describe('normalize', () => {
  it('drops the machine-specific prefix of an absolute import() path', () => {
    const one = normalize('typeof import("/var/folders/x/T/ship-night-api-abc/src/path")');
    const two = normalize('typeof import("/private/var/folders/y/T/ship-night-api-ZWQyfs/src/path")');
    expect(one).toBe('typeof import("src/path")');
    expect(two).toBe(one);
  });

  it('keeps the last segment of an absolute path without src/, and leaves relative paths alone', () => {
    expect(normalize('typeof import("/tmp/a/lib/path")')).toBe('typeof import("path")');
    expect(normalize('typeof import("./path")')).toBe('typeof import("./path")');
  });

  it('still drops a qualifying import("...") prefix', () => {
    expect(normalize('import("/tmp/a/src/types").QueryObject')).toBe('QueryObject');
  });
});
