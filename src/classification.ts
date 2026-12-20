/** How much a change matters to a consumer of the package, weakest first. */
export const CHANGE_LEVELS = ['chore', 'fix', 'feature', 'breaking'] as const;

export type ChangeLevel = (typeof CHANGE_LEVELS)[number];

export function levelRank(level: ChangeLevel): number {
  return CHANGE_LEVELS.indexOf(level);
}

/** The strongest of the given levels; `chore` for an empty list. */
export function strongestLevel(levels: readonly ChangeLevel[]): ChangeLevel {
  return levels.reduce<ChangeLevel>(
    (strongest, level) => (levelRank(level) > levelRank(strongest) ? level : strongest),
    'chore',
  );
}
