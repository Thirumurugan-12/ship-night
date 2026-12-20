import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classifyPr, compareApi, labelLevel, type ApiDiff } from '../src/api-diff/compare.js';
import { extractApi, type ApiEntry } from '../src/api-diff/extract.js';

const fixture = (side: 'before' | 'after'): string =>
  fileURLToPath(new URL(`./fixtures/api/${side}`, import.meta.url));

const before = extractApi(fixture('before'));
const after = extractApi(fixture('after'));
const names = (entries: readonly { name: string }[]): string[] => entries.map((entry) => entry.name).sort();

function functionEntry(name: string, parameters: ApiEntry['callSignatures'][number]['parameters']): ApiEntry {
  const signature = { typeParameters: [], parameters, returnType: 'string' };
  return { name, kind: 'function', signature: JSON.stringify(parameters), callSignatures: [signature] };
}

const stringParameter = { type: 'string', optional: false, rest: false };
const emptyDiff: ApiDiff = { removed: [], added: [], changed: [], classification: 'none' };

describe('extractApi', () => {
  it('resolves export * and named re-exports, and skips names that are not exported', () => {
    expect(names(before)).toEqual(
      ['Options', 'QUERY_SEPARATOR', 'changedSignature', 'joinUrl', 'oldName', 'parseQuery', 'removedHelper', 'withOptional'].sort(),
    );
  });

  it('normalizes signatures without parameter names', () => {
    const signatureOf = (name: string): string | undefined => before.find((entry) => entry.name === name)?.signature;
    expect(signatureOf('withOptional')).toBe('(string) => string');
    expect(signatureOf('joinUrl')).toBe('(string, ...Array<string>) => string');
    expect(signatureOf('Options')).toBe('{ trailingSlash: boolean }');
    expect(signatureOf('QUERY_SEPARATOR')).toBe("variable '&'");
  });

  it('throws when the entry file is missing', () => {
    expect(() => extractApi(fixture('before'), 'src/missing.ts')).toThrow(/not found/);
  });
});

describe('compareApi on the fixtures', () => {
  const diff = compareApi(before, after);

  it('reports removed and renamed exports as removed', () => {
    expect(names(diff.removed)).toEqual(['oldName', 'removedHelper']);
  });

  it('reports new exports, including those arriving through export *', () => {
    expect(names(diff.added)).toEqual(['addedHelper', 'newName', 'stringifyQuery']);
  });

  it('treats a changed signature as breaking and an appended optional parameter as compatible', () => {
    const compatibility = Object.fromEntries(diff.changed.map((change) => [change.name, change.compatible]));
    expect(compatibility).toEqual({ changedSignature: false, withOptional: true });
  });

  it('classifies the whole diff as breaking', () => {
    expect(diff.classification).toBe('breaking');
  });
});

describe('compareApi classification', () => {
  const plain = functionEntry('join', [stringParameter]);

  it('is none when nothing changed', () => {
    expect(compareApi([plain], [plain]).classification).toBe('none');
  });

  it('is feature for additions only', () => {
    expect(compareApi([plain], [plain, functionEntry('extra', [])]).classification).toBe('feature');
  });

  it('is feature for an appended optional or rest parameter', () => {
    const optional = functionEntry('join', [stringParameter, { type: 'string', optional: true, rest: false }]);
    const rest = functionEntry('join', [stringParameter, { type: 'Array<string>', optional: false, rest: true }]);
    expect(compareApi([plain], [optional]).classification).toBe('feature');
    expect(compareApi([plain], [rest]).classification).toBe('feature');
  });

  it('is breaking for an appended required parameter, a removed parameter or a kind change', () => {
    const required = functionEntry('join', [stringParameter, stringParameter]);
    const variable: ApiEntry = { ...plain, kind: 'variable', signature: 'variable string', callSignatures: [] };
    expect(compareApi([plain], [required]).classification).toBe('breaking');
    expect(compareApi([required], [plain]).classification).toBe('breaking');
    expect(compareApi([plain], [variable]).classification).toBe('breaking');
  });
});

describe('labelLevel', () => {
  it.each([
    ['feat: add helper', '', 'feature'],
    ['feat(query): add helper', '', 'feature'],
    ['fix: tidy query helpers', '', 'fix'],
    ['fix(join)!: drop legacy mode', '', 'breaking'],
    ['feat!: new api', '', 'breaking'],
    ['refactor: move files', 'BREAKING CHANGE: removed x', 'breaking'],
    ['chore: deps', '', 'chore'],
    ['docs: readme', '', 'chore'],
    ['Update README', '', 'chore'],
  ] as const)('%s -> %s', (title, body, expected) => {
    expect(labelLevel(title, body)).toBe(expected);
  });
});

describe('classifyPr', () => {
  it('flags a fix: PR that breaks the API as a disagreement and takes the evidence', () => {
    const result = classifyPr({ title: 'fix: tidy query helpers', apiDiff: compareApi(before, after) });
    expect(result).toEqual({ evidence: 'breaking', label: 'fix', final: 'breaking', disagreement: true });
  });

  it('trusts a stronger label when the API did not change', () => {
    const result = classifyPr({ title: 'feat: faster parsing', apiDiff: emptyDiff });
    expect(result).toEqual({ evidence: 'chore', label: 'feature', final: 'feature', disagreement: false });
  });

  it('agrees when label and evidence match', () => {
    const result = classifyPr({ title: 'feat: add helper', apiDiff: { ...emptyDiff, classification: 'feature' } });
    expect(result.disagreement).toBe(false);
    expect(result.final).toBe('feature');
  });
});
