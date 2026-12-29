import { describe, expect, it } from 'vitest';
import type { ChangeLevel } from '../src/classification.js';
import { bumpSemver, compareSemver, formatSemver, nextVersion, parseSemver } from '../src/semver.js';

describe('parseSemver', () => {
  it('parses plain, v-prefixed, prerelease and build versions', () => {
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver('v1.5.4')).toEqual({ major: 1, minor: 5, patch: 4, prerelease: [] });
    expect(parseSemver('2.0.0-rc.1+build.7')).toEqual({ major: 2, minor: 0, patch: 0, prerelease: ['rc', '1'] });
  });

  it.each(['', '1.2', '01.2.3', 'v', '1.2.3.4', 'latest'])('rejects %j', (text) => {
    expect(() => parseSemver(text)).toThrow(/Not a semantic version/);
  });

  it('round-trips through formatSemver', () => {
    expect(formatSemver(parseSemver('v3.1.0-beta.2'))).toBe('3.1.0-beta.2');
    // Build metadata is not part of a version's identity, so it is dropped on the way out.
    expect(formatSemver(parseSemver('1.2.3+build.7'))).toBe('1.2.3');
  });
});

describe('compareSemver', () => {
  it.each([
    ['1.0.0', '2.0.0', -1],
    ['1.2.0', '1.1.9', 1],
    ['1.2.3', 'v1.2.3', 0],
    ['1.0.0-rc.1', '1.0.0', -1],
    ['1.0.0-alpha', '1.0.0-alpha.1', -1],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1],
    ['1.0.0-beta.11', '1.0.0-beta.2', 1],
    ['1.0.0-beta', '1.0.0-alpha', 1],
    ['1.0.0+a', '1.0.0+b', 0],
  ] as const)('%s vs %s', (a, b, sign) => {
    expect(Math.sign(compareSemver(a, b))).toBe(sign);
  });
});

describe('bumpSemver', () => {
  it.each([
    ['1.2.3', 'major', '2.0.0'],
    ['1.2.3', 'minor', '1.3.0'],
    ['1.2.3', 'patch', '1.2.4'],
    ['1.2.3-rc.1', 'patch', '1.2.4'],
  ] as const)('%s + %s = %s', (version, level, expected) => {
    expect(bumpSemver(version, level)).toBe(expected);
  });
});

describe('nextVersion', () => {
  const cases: [string, ChangeLevel[], string | null][] = [
    ['1.5.4', ['fix'], '1.5.5'],
    ['1.5.4', ['fix', 'feature'], '1.6.0'],
    ['1.5.4', ['chore', 'fix', 'breaking', 'feature'], '2.0.0'],
    ['0.4.2', ['breaking'], '0.5.0'],
    ['0.4.2', ['feature'], '0.5.0'],
    ['0.4.2', ['fix'], '0.4.3'],
    ['1.5.4', ['chore', 'chore'], null],
    ['1.5.4', [], null],
    ['v1.5.4', ['feature'], '1.6.0'],
  ];

  it.each(cases)('%s with %j -> %s', (current, classifications, expected) => {
    expect(nextVersion(current, classifications)).toBe(expected);
  });
});
