import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkChanges } from '../src/api-diff/check.js';
import { compareApi, withChanges, type ApiChange, type ApiDiff } from '../src/api-diff/compare.js';
import { extractApi } from '../src/api-diff/extract.js';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A temp checkout whose `src/index.ts` holds `source`. */
function checkout(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'api-diff-check-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'index.ts'), source);
  return dir;
}

/** The text diff, then the checker pass over its changed entries, as Scout runs them. */
function checkedDiff(beforeSource: string, afterSource: string): ApiDiff {
  const beforeDir = checkout(beforeSource);
  const afterDir = checkout(afterSource);
  const diff = compareApi(extractApi(beforeDir), extractApi(afterDir));
  return withChanges(diff, checkChanges({ beforeDir, afterDir, entry: 'src/index.ts', changes: diff.changed }));
}

function onlyChange(diff: ApiDiff): ApiChange {
  expect(diff.changed).toHaveLength(1);
  const [change] = diff.changed;
  if (!change) {
    throw new Error('no change');
  }
  return change;
}

const PARSE_FILENAME_BEFORE = `export function parseFilename(input = '', { strict }: { strict: any }): string | undefined {
  const name = input.split('/').pop();
  return strict && !name?.includes('.') ? undefined : name;
}
`;
const PARSE_FILENAME_AFTER = `export function parseFilename(input = '', opts?: { strict?: boolean }): string | undefined {
  const name = input.split('/').pop();
  return opts?.strict && !name?.includes('.') ? undefined : name;
}
`;

describe('checkChanges on functions', () => {
  it('accepts the parseFilename optional-chaining change the text rule called breaking', () => {
    const beforeDir = checkout(PARSE_FILENAME_BEFORE);
    const afterDir = checkout(PARSE_FILENAME_AFTER);
    const text = compareApi(extractApi(beforeDir), extractApi(afterDir));
    expect(text.classification).toBe('breaking');
    expect(text.changed[0]?.decidedBy).toBe('text');

    const checked = withChanges(text, checkChanges({ beforeDir, afterDir, entry: 'src/index.ts', changes: text.changed }));
    expect(onlyChange(checked)).toMatchObject({ name: 'parseFilename', compatible: true, extension: false, decidedBy: 'checker' });
    expect(checked.classification).toBe('none');
  });

  it('calls a removed parameter breaking, even though fewer parameters are assignable', () => {
    const change = onlyChange(
      checkedDiff(
        'export function join(a: string, b: string): string { return a + b; }\n',
        'export function join(a: string): string { return a; }\n',
      ),
    );
    expect(change).toMatchObject({ compatible: false, decidedBy: 'checker', reason: 'accepts fewer arguments than before' });
  });

  it('calls a narrowed parameter type breaking', () => {
    const diff = checkedDiff(
      'export function size(input: string | number): number { return String(input).length; }\n',
      'export function size(input: string): number { return input.length; }\n',
    );
    expect(onlyChange(diff)).toMatchObject({ compatible: false, decidedBy: 'checker' });
    expect(diff.classification).toBe('breaking');
  });

  it('accepts a required parameter made optional', () => {
    const diff = checkedDiff(
      'export function greet(name: string): string { return name; }\n',
      "export function greet(name?: string): string { return name ?? 'you'; }\n",
    );
    expect(onlyChange(diff)).toMatchObject({ compatible: true, extension: false, decidedBy: 'checker' });
    expect(diff.classification).toBe('none');
  });

  it('treats an appended optional parameter as a compatible extension', () => {
    const diff = checkedDiff(
      'export function greet(name: string): string { return name; }\n',
      'export function greet(name: string, loud?: boolean): string { return loud ? name.toUpperCase() : name; }\n',
    );
    expect(onlyChange(diff)).toMatchObject({ compatible: true, extension: true, decidedBy: 'checker' });
    expect(diff.classification).toBe('feature');
  });

  it('calls a widened return type breaking', () => {
    const change = onlyChange(
      checkedDiff(
        'export function id(): string { return "a"; }\n',
        'export function id(): string | number { return 1; }\n',
      ),
    );
    expect(change).toMatchObject({ compatible: false, decidedBy: 'checker' });
  });

  it('accepts a changed exported const whose new type still fits the old one', () => {
    const change = onlyChange(checkedDiff("export const SEP: string = '&';\n", "export const SEP = '&' as const;\n"));
    expect(change).toMatchObject({ compatible: true, decidedBy: 'checker' });
  });
});

describe('checkChanges on types', () => {
  it('accepts an added optional interface property as an extension', () => {
    const diff = checkedDiff('export interface Options { strict: boolean }\n', 'export interface Options { strict: boolean; trailing?: boolean }\n');
    expect(onlyChange(diff)).toMatchObject({ compatible: true, extension: true, decidedBy: 'checker' });
    expect(diff.classification).toBe('feature');
  });

  it('calls an added required interface property breaking', () => {
    const change = onlyChange(
      checkedDiff('export interface Options { strict: boolean }\n', 'export interface Options { strict: boolean; trailing: boolean }\n'),
    );
    expect(change).toMatchObject({ compatible: false, decidedBy: 'checker' });
  });

  it('checks type aliases in both directions', () => {
    const change = onlyChange(checkedDiff("export type Mode = 'a' | 'b';\n", "export type Mode = 'a' | 'b' | 'c';\n"));
    expect(change).toMatchObject({ compatible: false, decidedBy: 'checker' });
  });

  it('calls a removed union member breaking (an assignment must not narrow the probe)', () => {
    const diff = checkedDiff("export type Mode = 'a' | 'b' | 'c';\n", "export type Mode = 'a' | 'b';\n");
    expect(onlyChange(diff)).toMatchObject({ compatible: false, decidedBy: 'checker' });
    expect(diff.classification).toBe('breaking');
  });

  it('calls a removed member of an object union breaking', () => {
    const diff = checkedDiff(
      "export type Shape = { kind: 'a' } | { kind: 'b'; size: number };\n",
      "export type Shape = { kind: 'a' };\n",
    );
    expect(onlyChange(diff)).toMatchObject({ compatible: false, decidedBy: 'checker' });
  });

  it('still accepts an identical-meaning union rewritten in another order', () => {
    const diff = checkedDiff("export type Mode = 'a' | 'b';\n", "export type Mode = 'b' | 'a' | 'b';\n");
    expect(diff.changed.every((change) => change.compatible)).toBe(true);
    expect(diff.classification).toBe('none');
  });

  it('leaves generic types to the text rule', () => {
    const change = onlyChange(
      checkedDiff('export interface Box<T> { value: T }\n', 'export interface Box<T> { value: T; label?: string }\n'),
    );
    expect(change).toMatchObject({ compatible: false, decidedBy: 'text', reason: 'generic types are breaking unless identical' });
  });
});

describe('checkChanges fallbacks', () => {
  it('keeps the conservative text rule for classes', () => {
    const change = onlyChange(checkedDiff('export class A { a = 1; }\n', 'export class A { a = 1; b?: number; }\n'));
    expect(change).toMatchObject({ compatible: false, decidedBy: 'text', reason: 'class changes are breaking unless identical' });
  });

  it('falls back to the text rule with a reason when an entry is missing', () => {
    const beforeDir = checkout('export function f(a: string): string { return a; }\n');
    const afterDir = checkout('export function f(a?: string): string { return a ?? ""; }\n');
    const diff = compareApi(extractApi(beforeDir), extractApi(afterDir));
    const [change] = checkChanges({ beforeDir, afterDir, entry: 'src/missing.ts', changes: diff.changed });
    expect(change).toMatchObject({ compatible: false, decidedBy: 'text', reason: expect.stringContaining('API entry missing') });
  });

  it('falls back when the probe cannot be built', () => {
    const beforeDir = checkout('export function f(a: string): string { return a; }\n');
    const afterDir = checkout('export function f(a?: string): string { return a ?? ""; }\n');
    const diff = compareApi(extractApi(beforeDir), extractApi(afterDir));
    // An entry that is not a module makes the probe's `import * as` lines fail.
    writeFileSync(join(afterDir, 'src', 'script.ts'), 'const notAModule = 1;\n');
    writeFileSync(join(beforeDir, 'src', 'script.ts'), 'const notAModule = 1;\n');
    const [change] = checkChanges({ beforeDir, afterDir, entry: 'src/script.ts', changes: diff.changed });
    expect(change).toMatchObject({ decidedBy: 'text', reason: expect.stringContaining('probe did not build') });
  });
});
