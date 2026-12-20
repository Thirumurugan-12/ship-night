import type { SonarIssue } from '../sonar/client.js';

export const MAX_REPAIR_ROUNDS = 3;

export function formatIssue(issue: SonarIssue): string {
  return `- [${issue.rule}] ${issue.file}:${issue.line ?? '?'} ${issue.message} (${issue.severity.toLowerCase()})`;
}

/** The files a repair may touch: exactly the files SonarQube flagged, sorted. */
export function repairFiles(issues: readonly SonarIssue[]): string[] {
  return [...new Set(issues.map((issue) => issue.file).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** One scoped repair prompt for Tirion: the exact SonarQube issues and the exact files it may touch. */
export function buildRepairPrompt(issues: readonly SonarIssue[], allowedFiles: readonly string[], round: number): string {
  return [
    `SonarQube reports new issues on this release branch (repair round ${round} of ${MAX_REPAIR_ROUNDS}). Fix them.`,
    '',
    'Issues (rule, file:line, message):',
    ...issues.map(formatIssue),
    '',
    'You may change exactly these files and no others:',
    ...allowedFiles.map((file) => `- ${file}`),
    '',
    'Keep behaviour and the public API unchanged. Do not run git commands, install packages, or edit tests.',
  ].join('\n');
}
