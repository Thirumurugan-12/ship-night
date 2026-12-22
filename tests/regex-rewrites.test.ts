/**
 * Edge cases for the parsers rewritten without backtracking regexes (Sonar typescript:S8786).
 * Each expected value is what the original regular expression produced for that input.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toSlackMrkdwn } from '../src/brief/deliver.js';
import { parseSupervisorLog } from '../src/report/load.js';
import { ordinalWords } from '../src/report/voice.js';
import { briefShipping, releaseIdOf, selectRuns, versionOf } from '../src/verify/checks.js';
import { parsePlugTranscript, parseSupervisor, shippedBefore } from '../src/verify/runlog.js';

describe('Slack mrkdwn', () => {
  it('turns only `#`\u2013`######` plus whitespace into a heading', () => {
    const cases: [string, string][] = [
      ['# Title', '*Title*'],
      ['###### Six', '*Six*'],
      ['####### Seven', '####### Seven'],
      ['#NoSpace', '#NoSpace'],
      ['## ', '**'],
      ['##   spaced   ', '*spaced   *'],
      ['## a\rb', '## a\rb'],
      ['##\r', '**'],
      [' # not a heading', ' # not a heading'],
    ];
    for (const [markdown, slack] of cases) expect(toSlackMrkdwn(markdown)).toBe(slack);
  });

  it('turns only http(s) links with a non-empty text and url into <url|text>', () => {
    const cases: [string, string][] = [
      [
        '[PR #1](https://x.test/1) and [b](http://y) [c](ftp://z) [](https://e) [d](https://)',
        '<https://x.test/1|PR #1> and <http://y|b> [c](ftp://z) [](https://e) [d](https://)',
      ],
      ['[a[b](https://x) [a](x [b](https://y) [a](https://[b](https://c)', '<https://x|a[b> [a](x <https://y|b> <https://[b](https://c|a>'],
      [
        '[a](https://x y) [a]](https://x) [[a]](https://x) [a] (https://x) [a](https://x',
        '[a](https://x y) [a]](https://x) [[a]](https://x) [a] (https://x) [a](https://x',
      ],
      ['[a\nb](https://x)', '[a\nb](https://x)'],
    ];
    for (const [markdown, slack] of cases) expect(toSlackMrkdwn(markdown)).toBe(slack);
  });

  it('stays fast on long runs of brackets and hashes', () => {
    const started = Date.now();
    toSlackMrkdwn(`${'['.repeat(50_000)}\n${'#'.repeat(50_000)} x\n[a](https://${'x'.repeat(50_000)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('versions and folder names', () => {
  it('versionOf takes the longest version that ends the text', () => {
    const cases: [string, string | undefined][] = [
      ['1.2.3', 'v1.2.3'],
      ['x1.2.3', 'v1.2.3'],
      ['vv1.2.3', 'v1.2.3'],
      [' 1.2.3', 'v1.2.3'],
      ['12.3.4', 'v12.3.4'],
      ['1.2.3.4.5', 'v3.4.5'],
      ['1-2.3.4', 'v2.3.4'],
      ['v1.2.3-a-4.5.6', 'v1.2.3-a-4.5.6'],
      ['a@b@v1.2.3', 'v1.2.3'],
      ['1.2.3-', undefined],
      ['v1.2.3 ', undefined],
      ['1.2.3_x', undefined],
      ['1.2.3-x_y', undefined],
    ];
    for (const [value, version] of cases) expect(versionOf(value)).toBe(version);
    expect(versionOf(`${'1.'.repeat(30_000)}x`)).toBeUndefined();
  });

  it('releaseIdOf and run folder names ignore trailing separators', () => {
    expect(['', '/', '//', 'a//', 'a/b/'].map(releaseIdOf)).toEqual(['', '', '', 'a', 'b']);
    expect(releaseIdOf('a\\b\\\\')).toBe('a\\b\\\\');
    const names = ['x/dry-run', 'x/dry-run//', 'x/dry-runa//', 'x\\dry-run-1\\\\/', 'x/dry-runa/b/'].map((dir) => selectRuns([dir]).skipped[0]?.run);
    expect(names).toEqual(['dry-run', 'dry-run', 'dry-runa', 'dry-run-1', undefined]);
  });

  it('Shipping bullets need a version right after the opening **', () => {
    const cases: [string, string[]][] = [
      ['- **v1.2.3** x', ['v1.2.3']],
      ['* **1.2.3-rc.1**', ['v1.2.3-rc.1']],
      ['-  **v1.2.3 beta**', []],
      ['- **v1.2.3', []],
      ['- **v1.2*3**', []],
      ['- **x1.2.3**', []],
      ['- ****', []],
      ['-**v1.2.3**', []],
      ['- **v1.2.3*x**', []],
    ];
    for (const [line, versions] of cases) expect(briefShipping(`## Shipping\n${line}`)).toEqual(versions);
  });
});

describe('run-log lines', () => {
  it('reads the release from a transcript header', () => {
    const cases: [string, string | null][] = [
      ['--- o/r v1.2.3 (shipped) ---', 'v1.2.3'],
      ['--- o/r v1.2.3-rc.1 (x', 'v1.2.3-rc.1'],
      ['--- o/r v1.2.3x(y (x', 'v1.2.3x(y'],
      ['--- o/r 1.2.3 (x', null],
      ['--- o/r v1.2 (x', null],
      ['--- o/r  v1.2.3 (x', null],
      ['--- o/r v1.2.3  (x', null],
    ];
    for (const [line, release] of cases) expect(parsePlugTranscript('t.txt', line).release).toBe(release);
  });

  it('splits supervisor lines into timestamp and text', () => {
    const cases: [string, string | null, string | null][] = [
      ['2026-12-21T09:29:04Z  supervisor: up', 'supervisor: up', 'up'],
      ['2026-12-21T09:29:04.123Z\tx  y', 'x  y', 'x  y'],
      ['2026-12-21T09:29:04Z \r b', 'b', 'b'],
      ['2026-12-21T09:29:04Z', null, null],
      ['2026-12-21T09:29:04Zx', null, null],
      ['2026-12-21T09:29:04Z a\rb', null, null],
      ['2026-12-21T09:29:04.Z x', null, null],
      ['2026-12-21 09:29:04Z x', null, '09:29:04Z x'],
      ['garbage line', null, null],
    ];
    for (const [line, text, message] of cases) {
      const problems: string[] = [];
      expect(parseSupervisor(line, problems)[0]?.text ?? null).toBe(text);
      expect(problems).toHaveLength(text === null ? 1 : 0);
      expect(parseSupervisorLog(line)[0]?.message ?? null).toBe(message);
    }
  });

  it('reads shipped versions after the first @ that starts a whitespace-free version', () => {
    const cases: [string, string | null][] = [
      ['o/r@v1.2.3', 'v1.2.3'],
      ['o/r@v1.2.3-rc.1', 'v1.2.3-rc.1'],
      ['a@v1.2.3@v4.5.6', 'v1.2.3@v4.5.6'],
      ['a@x@v1.2.3', 'v1.2.3'],
      ['a b@v1.2.3', 'v1.2.3'],
      ['o/r@v1.2.3@', 'v1.2.3@'],
      ['o/r@1.2.3', null],
      ['a@v1.2.3 b', null],
      ['a@v1.2', null],
    ];
    const root = mkdtempSync(join(tmpdir(), 'shipped-'));
    try {
      cases.forEach(([id], index) => {
        const dir = join(root, `run-${index}`);
        mkdirSync(dir);
        const event = { ts: new Date(index * 1000).toISOString(), release_id: id, step: 'shipper.merge_tag_release', status: 'done', detail: { verdict: 'shipped' } };
        writeFileSync(join(dir, 'night-shift.jsonl'), `${JSON.stringify(event)}\n`);
      });
      const shipped = shippedBefore(root, 'none', Number.POSITIVE_INFINITY);
      const expected = cases.flatMap(([, version], index) => (version === null ? [] : [{ version, run: `run-${index}` }]));
      expect(shipped.map(({ version, run }) => ({ version, run }))).toEqual(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ordinal words', () => {
  it('changes only the last word', () => {
    const ordinals = [0, 1, 2, 3, 12, 20, 21, 40, 99, 100, 101, 112].map(ordinalWords);
    expect(ordinals).toEqual([
      'zeroth',
      'first',
      'second',
      'third',
      'twelfth',
      'twentieth',
      'twenty-first',
      'fortieth',
      'ninety-ninth',
      'one hundredth',
      'one hundred and first',
      'one hundred and twelfth',
    ]);
  });
});
