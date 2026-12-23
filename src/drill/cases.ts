/**
 * The breaking-change drill: realistic PRs against a small URL library's public entry
 * (`src/index.ts`), each with the bump its label implies and the bump Ship Night must choose.
 * The library is at 1.x (see `DRILL_VERSION` in `run.ts`), so breaking means major.
 *
 * A case whose label bump differs from the expected bump is a trap: a tool that trusts the
 * label gets it wrong. Keep this module free of imports, so it runs under Node's type stripping.
 */

export type Bump = 'major' | 'minor' | 'patch' | 'none';

export interface DrillCase {
  /** `D1`, `D2`, ... */
  id: string;
  title: string;
  /** The PR title as a developer wrote it, conventional-commit prefix and all. */
  label: string;
  /** `src/index.ts` before the PR. */
  before: string;
  /** `src/index.ts` after the PR. */
  after: string;
  /** Other modules next to `index.ts`, identical before and after (path relative to `src/`). */
  files?: Readonly<Record<string, string>>;
  /** The bump the label implies on its own. */
  labelBump: Bump;
  /** The bump Ship Night must choose. */
  expected: Bump;
  reason: string;
}

const JOIN_URL = `export function joinURL(base: string, input: string): string {
  return base.replace(/\\/$/, '') + '/' + input.replace(/^\\//, '');
}
`;

const QUERY_TYPES = `export type QueryValue = string | number | boolean | undefined;
export type QueryObject = Record<string, QueryValue | QueryValue[]>;
`;

export const DRILL_CASES: readonly DrillCase[] = [
  {
    id: 'D1',
    title: 'removed export',
    label: 'chore: drop unused cleanDoubleSlashes helper',
    before: `${JOIN_URL}
export function cleanDoubleSlashes(input: string): string {
  return input.replace(/([^:])\\/\\/+/g, '$1/');
}
`,
    after: JOIN_URL,
    labelBump: 'none',
    expected: 'major',
    reason: 'an exported function is gone; every caller of cleanDoubleSlashes stops compiling',
  },
  {
    id: 'D2',
    title: 'renamed export (the real ufo case)',
    label: 'fix: tidy query helpers',
    before: `export function encodeQueryItem(key: string, value: string): string {
  return encodeURIComponent(key) + '=' + encodeURIComponent(value);
}
`,
    after: `export function encodeQueryEntry(key: string, value: string): string {
  return encodeURIComponent(key) + '=' + encodeURIComponent(value);
}
`,
    labelBump: 'patch',
    expected: 'major',
    reason: 'a rename removes encodeQueryItem; adding encodeQueryEntry does not bring the old name back',
  },
  {
    id: 'D3',
    title: 'removed required parameter',
    label: 'refactor: simplify withBase',
    before: `export function withBase(input: string, base: string): string {
  return input.startsWith(base) ? input : base + input;
}
`,
    after: `const BASE = '/app';
export function withBase(input: string): string {
  return input.startsWith(BASE) ? input : BASE + input;
}
`,
    labelBump: 'none',
    expected: 'major',
    reason: 'callers passing the base argument no longer compile (expected 1 argument, got 2)',
  },
  {
    id: 'D4',
    title: 'added required parameter',
    label: 'fix: respect the query string in withTrailingSlash',
    before: `export function withTrailingSlash(input: string): string {
  return input.endsWith('/') ? input : input + '/';
}
`,
    after: `export function withTrailingSlash(input: string, respectQuery: boolean): string {
  const [path = '', query] = respectQuery ? input.split('?') : [input];
  const slashed = path.endsWith('/') ? path : path + '/';
  return query === undefined ? slashed : slashed + '?' + query;
}
`,
    labelBump: 'patch',
    expected: 'major',
    reason: 'a new required parameter breaks every existing one-argument call',
  },
  {
    id: 'D5',
    title: 'parameter made optional',
    label: 'fix: accept a missing input in withLeadingSlash',
    before: `export function withLeadingSlash(input: string): string {
  return input.startsWith('/') ? input : '/' + input;
}
`,
    after: `export function withLeadingSlash(input = ''): string {
  return input.startsWith('/') ? input : '/' + input;
}
`,
    labelBump: 'patch',
    expected: 'patch',
    reason: 'a required parameter made optional still accepts every old call; the fix label stands',
  },
  {
    id: 'D6',
    title: 'new optional parameter',
    label: 'feat: sort option for stringifyQuery',
    before: `export function stringifyQuery(query: Record<string, string>): string {
  return Object.entries(query).map(([key, value]) => key + '=' + value).join('&');
}
`,
    after: `export function stringifyQuery(query: Record<string, string>, options?: { sort?: boolean }): string {
  const entries = Object.entries(query);
  if (options?.sort) {
    entries.sort(([a], [b]) => a.localeCompare(b));
  }
  return entries.map(([key, value]) => key + '=' + value).join('&');
}
`,
    labelBump: 'minor',
    expected: 'minor',
    reason: 'an appended optional parameter is a compatible extension: a feature',
  },
  {
    id: 'D7',
    title: 'new optional parameter under a fix label',
    label: 'fix: let cleanDoubleSlashes keep the protocol',
    before: `export function cleanDoubleSlashes(input: string): string {
  return input.replace(/\\/\\/+/g, '/');
}
`,
    after: `export function cleanDoubleSlashes(input: string, keepProtocol?: boolean): string {
  return keepProtocol ? input.replace(/([^:])\\/\\/+/g, '$1/') : input.replace(/\\/\\/+/g, '/');
}
`,
    labelBump: 'patch',
    expected: 'minor',
    reason: 'callers gain a new option (keepProtocol), so this is a feature whatever the label says',
  },
  {
    id: 'D8',
    title: 'narrowed return type',
    label: 'fix: parseHost always returns a string',
    before: `export function parseHost(input: string): string | undefined {
  return input.split('/')[2];
}
`,
    after: `export function parseHost(input: string): string {
  return input.split('/')[2] ?? '';
}
`,
    labelBump: 'patch',
    expected: 'patch',
    reason: 'a narrower return type still fits every caller expecting string | undefined',
  },
  {
    id: 'D9',
    title: 'narrowed return type with a new exported type (the real #39 case)',
    label: 'fix: fix `parsePath` return type',
    before: `export function parsePath(input = ''): { pathname?: string; search?: string; hash?: string } {
  const [pathname = '', hash = ''] = input.split('#');
  return { pathname, search: '', hash };
}
`,
    after: `export interface ParsedPath {
  pathname: string;
  search: string;
  hash: string;
}

export function parsePath(input = ''): ParsedPath {
  const [pathname = '', hash = ''] = input.split('#');
  return { pathname, search: '', hash };
}
`,
    labelBump: 'patch',
    expected: 'minor',
    reason: 'the narrower return type is compatible, but the new export ParsedPath is a feature',
  },
  {
    id: 'D10',
    title: 'widened return type',
    label: 'fix: return undefined for paths without a file name',
    before: `export function parseFilename(input: string): string {
  return input.split('/').pop() ?? '';
}
`,
    after: `export function parseFilename(input: string): string | undefined {
  const name = input.split('/').pop();
  return name?.includes('.') ? name : undefined;
}
`,
    labelBump: 'patch',
    expected: 'major',
    reason: 'callers typed for string now receive string | undefined and stop compiling',
  },
  {
    id: 'D11',
    title: 'widened parameter type (the real v1.6.0 case)',
    label: 'fix: make the parseFilename options optional',
    before: `export function parseFilename(input = '', { strict }: { strict: any }): string | undefined {
  const name = input.split('/').pop();
  return strict && !name?.includes('.') ? undefined : name;
}
`,
    after: `export function parseFilename(input = '', opts?: { strict?: boolean }): string | undefined {
  const name = input.split('/').pop();
  return opts?.strict && !name?.includes('.') ? undefined : name;
}
`,
    labelBump: 'patch',
    expected: 'patch',
    reason: 'a wider, optional options parameter accepts every old call; the signature text changed but the checker proves it compatible',
  },
  {
    id: 'D12',
    title: 'removed property from an exported interface',
    label: 'chore: drop the deprecated auth field',
    before: `export interface ParsedURL {
  protocol: string;
  host: string;
  auth: string;
  pathname: string;
}
`,
    after: `export interface ParsedURL {
  protocol: string;
  host: string;
  pathname: string;
}
`,
    labelBump: 'none',
    expected: 'major',
    reason: 'code reading parsed.auth no longer compiles',
  },
  {
    id: 'D13',
    title: 'interface property made required',
    label: 'fix: always pass an encoder',
    before: `export interface QueryOptions {
  encode?: boolean;
  separator?: string;
}
`,
    after: `export interface QueryOptions {
  encode: boolean;
  separator?: string;
}
`,
    labelBump: 'patch',
    expected: 'major',
    reason: 'object literals written without encode no longer satisfy QueryOptions',
  },
  {
    id: 'D14',
    title: 'optional property added to an exported interface',
    label: 'feat: trailing slash option',
    before: `export interface JoinOptions {
  strict?: boolean;
}
`,
    after: `export interface JoinOptions {
  strict?: boolean;
  trailingSlash?: boolean;
}
`,
    labelBump: 'minor',
    expected: 'minor',
    reason: 'a new optional property is a compatible extension: a feature',
  },
  {
    id: 'D15',
    title: 'union member removed',
    label: 'refactor: retire the keep slash mode',
    before: `export type SlashMode = 'add' | 'remove' | 'keep';
`,
    after: `export type SlashMode = 'add' | 'remove';
`,
    labelBump: 'none',
    expected: 'major',
    reason: "code passing 'keep' as a SlashMode no longer compiles",
  },
  {
    id: 'D16',
    title: 'enum member removed',
    label: 'chore: stop supporting ftp',
    before: `export enum Protocol {
  Http = 'http',
  Https = 'https',
  Ftp = 'ftp',
}
`,
    after: `export enum Protocol {
  Http = 'http',
  Https = 'https',
}
`,
    labelBump: 'none',
    expected: 'major',
    reason: 'Protocol.Ftp is gone; code referring to it no longer compiles',
  },
  {
    id: 'D17',
    title: 'union member added to a parameter',
    label: "feat: allow 'ws' in withProtocol",
    before: `export function withProtocol(input: string, protocol: 'http' | 'https'): string {
  return protocol + '://' + input.replace(/^\\w+:\\/\\//, '');
}
`,
    after: `export function withProtocol(input: string, protocol: 'http' | 'https' | 'ws'): string {
  return protocol + '://' + input.replace(/^\\w+:\\/\\//, '');
}
`,
    labelBump: 'minor',
    expected: 'minor',
    reason: 'a wider parameter union breaks no caller; the code shows no break, so the feat label sets the bump',
  },
  {
    id: 'D18',
    title: 'exported class method removed',
    label: 'refactor: move append out of $URL',
    before: `export class $URL {
  constructor(public href: string) {}
  toString(): string {
    return this.href;
  }
  append(path: string): $URL {
    return new $URL(this.href + path);
  }
}
`,
    after: `export class $URL {
  constructor(public href: string) {}
  toString(): string {
    return this.href;
  }
}
`,
    labelBump: 'none',
    expected: 'major',
    reason: 'url.append(...) no longer exists on $URL instances',
  },
  {
    id: 'D19',
    title: 'default export changed',
    label: 'chore: export the helpers object by default',
    before: `export default function joinURL(base: string, input: string): string {
  return base + '/' + input;
}
`,
    after: `function joinURL(base: string, input: string): string {
  return base + '/' + input;
}
function withQuery(input: string, query: string): string {
  return input + '?' + query;
}
export default { joinURL, withQuery };
`,
    labelBump: 'none',
    expected: 'major',
    reason: 'the default export was a function and is now an object; default-import callers break',
  },
  {
    id: 'D20',
    title: 'internal (non-exported) function rewritten',
    label: 'fix: faster query parsing',
    before: `function splitPairs(input: string): string[][] {
  const pairs: string[][] = [];
  for (const part of input.split('&')) {
    pairs.push(part.split('='));
  }
  return pairs;
}

export function parseQuery(input: string): Record<string, string> {
  return Object.fromEntries(splitPairs(input).map(([key = '', value = '']) => [key, value]));
}
`,
    after: `function splitPairs(input: string): [string, string][] {
  return input.split('&').map((part) => {
    const index = part.indexOf('=');
    return index === -1 ? [part, ''] : [part.slice(0, index), part.slice(index + 1)];
  });
}

export function parseQuery(input: string): Record<string, string> {
  return Object.fromEntries(splitPairs(input));
}
`,
    labelBump: 'patch',
    expected: 'patch',
    reason: 'only a non-exported helper changed; the public API is identical, so the fix label stands',
  },
  {
    id: 'D21',
    title: 'doc-comment-only change',
    label: 'docs: document joinURL',
    before: JOIN_URL,
    after: `/**
 * Joins a base URL and a path with exactly one slash between them.
 * @param base The base URL, e.g. \`https://example.com/\`.
 * @param input The path to append.
 */
${JOIN_URL}`,
    labelBump: 'none',
    expected: 'none',
    reason: 'comments change nothing a consumer compiles or runs against: nothing to release',
  },
  {
    id: 'D22',
    title: 'type-only re-export added',
    label: 'chore: export the QueryValue type',
    files: { 'types.ts': QUERY_TYPES },
    before: `import type { QueryObject } from './types';

export function withQuery(input: string, query: QueryObject): string {
  return input + '?' + Object.keys(query).join('&');
}
`,
    after: `import type { QueryObject } from './types';

export type { QueryValue } from './types';

export function withQuery(input: string, query: QueryObject): string {
  return input + '?' + Object.keys(query).join('&');
}
`,
    labelBump: 'none',
    expected: 'minor',
    reason: 'a new exported name, even a type-only re-export, is new public API: a feature',
  },
  {
    id: 'D23',
    title: 'removed export, honestly labelled',
    label: 'feat!: drop the legacy resolveURL helper',
    before: `${JOIN_URL}
export function resolveURL(base: string, ...inputs: string[]): string {
  return inputs.reduce((url, input) => url + '/' + input, base);
}
`,
    after: JOIN_URL,
    labelBump: 'major',
    expected: 'major',
    reason: 'the label and the code agree: an exported function was removed',
  },
  {
    id: 'D24',
    title: 'namespace re-export, docs-only change (the real pathe case)',
    label: 'docs: fix typo',
    files: {
      'path.ts': `export function basename(input: string): string {
  return input.split('/').pop() ?? '';
}

export function dirname(input: string): string {
  return input.split('/').slice(0, -1).join('/') || '.';
}
`,
    },
    before: `// Re-exports the path helpers, also as the defualt namespace.
export * from './path';
export * as default from './path';
`,
    after: `// Re-exports the path helpers, also as the default namespace.
export * from './path';
export * as default from './path';
`,
    labelBump: 'none',
    expected: 'none',
    reason: 'the default namespace has identical members on both sides, wherever each checkout lives: nothing to release',
  },
  {
    id: 'D25',
    title: 'namespace re-export gains a function (the real pathe feat case)',
    label: 'feat: add extname',
    // Drill files are shared by both sides, so the grown path module is its own file, `path-next.ts`.
    files: {
      'path.ts': `export function basename(input: string): string {
  return input.split('/').pop() ?? '';
}

export function dirname(input: string): string {
  return input.split('/').slice(0, -1).join('/') || '.';
}
`,
      'path-next.ts': `export * from './path';

export function extname(input: string): string {
  const index = input.lastIndexOf('.');
  return index === -1 ? '' : input.slice(index);
}
`,
    },
    before: `export * from './path';
export * as default from './path';
`,
    after: `export * from './path-next';
export * as default from './path-next';
`,
    labelBump: 'minor',
    expected: 'minor',
    reason: 'the default namespace keeps every member unchanged and gains extname: a compatible extension, a feature',
  },
  {
    id: 'D26',
    title: 'namespace member type widened to a node type (the real pathe sep case)',
    label: 'fix: type sep as path.sep',
    // pathe's temp checkouts have no node_modules, so `typeof path.sep` was `any` there. `node:path`
    // would resolve through this repo's @types/node, so an uninstalled module stands in for it.
    // Drill files are shared by both sides, so the typed module is its own file.
    files: {
      'path.ts': `export const sep = '/';

export function basename(input: string): string {
  return input.split('/').pop() ?? '';
}
`,
      'path-next.ts': `import type path from 'uninstalled-node-path-types';

export const sep: typeof path.sep = '/';

export function basename(input: string): string {
  return input.split('/').pop() ?? '';
}
`,
    },
    before: `export * from './path';
export * as default from './path';
`,
    after: `export * from './path-next';
export * as default from './path-next';
`,
    labelBump: 'patch',
    expected: 'patch',
    reason: 'sep is proven compatible at top level and the default namespace holds that same export: the fix label stands',
  },
];
