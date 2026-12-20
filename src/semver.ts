import { strongestLevel, type ChangeLevel } from './classification.js';

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated prerelease identifiers, empty for a release version. */
  prerelease: string[];
}

export type BumpLevel = 'major' | 'minor' | 'patch';

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Parses `1.2.3`, `v1.2.3`, `1.2.3-rc.1` and `1.2.3+build`; throws on anything else. */
export function parseSemver(text: string): SemVer {
  const match = SEMVER_PATTERN.exec(text.trim());
  if (!match) {
    throw new Error(`Not a semantic version: "${text}"`);
  }
  const [, major = '0', minor = '0', patch = '0', prerelease] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease ? prerelease.split('.') : [],
  };
}

export function formatSemver(version: SemVer): string {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  return version.prerelease.length > 0 ? `${core}-${version.prerelease.join('.')}` : core;
}

/** Negative when a < b, zero when equal, positive when a > b (build metadata is ignored). */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  return (
    left.major - right.major ||
    left.minor - right.minor ||
    left.patch - right.patch ||
    comparePrerelease(left.prerelease, right.prerelease)
  );
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) {
    // A release version ranks above any of its prereleases.
    return right.length - left.length;
  }
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const order = compareIdentifier(left[index] ?? '', right[index] ?? '');
    if (order !== 0) {
      return order;
    }
  }
  return left.length - right.length;
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    return Number(left) - Number(right);
  }
  if (leftNumeric !== rightNumeric) {
    // Numeric identifiers rank below alphanumeric ones.
    return leftNumeric ? -1 : 1;
  }
  return left < right ? -1 : Number(left > right);
}

export function bumpSemver(version: string, level: BumpLevel): string {
  const { major, minor, patch } = parseSemver(version);
  const bumped: Record<BumpLevel, SemVer> = {
    major: { major: major + 1, minor: 0, patch: 0, prerelease: [] },
    minor: { major, minor: minor + 1, patch: 0, prerelease: [] },
    patch: { major, minor, patch: patch + 1, prerelease: [] },
  };
  return formatSemver(bumped[level]);
}

/** Which part of the version a change level moves; `null` means nothing to release. */
export function bumpLevelFor(level: ChangeLevel, currentMajor: number): BumpLevel | null {
  switch (level) {
    case 'breaking':
      // Before 1.0.0 the minor number carries breaking changes.
      return currentMajor === 0 ? 'minor' : 'major';
    case 'feature':
      return 'minor';
    case 'fix':
      return 'patch';
    case 'chore':
      return null;
  }
}

/**
 * The version to release after `current` given the classification of every merged change,
 * or `null` when only chores were merged.
 */
export function nextVersion(current: string, classifications: readonly ChangeLevel[]): string | null {
  const level = bumpLevelFor(strongestLevel(classifications), parseSemver(current).major);
  return level === null ? null : bumpSemver(current, level);
}
