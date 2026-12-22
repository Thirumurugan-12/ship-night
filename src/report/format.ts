/** Formatting shared by every report renderer: durations, clock times, money, escaping, row data. */
import type { Bump, ReleaseRecord, ShiftRecord } from './record.ts';

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escapes for HTML, then turns `code` spans into <code> elements. */
export function htmlWithCode(text: string): string {
  return escapeHtml(text).replace(/`([^`]+)`/g, '<code>$1</code>');
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
}

/** `HH:MM` in UTC. */
export function clock(iso: string): string {
  return iso.slice(11, 16);
}

/** `YYYY-MM-DD`. */
export function day(iso: string): string {
  return iso.slice(0, 10);
}

export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function plural(count: number, word: string, many = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`;
}

/** `#52–#55, #60` from a list of PR numbers. */
export function prRanges(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let index = 0;
  while (index < sorted.length) {
    const first = sorted[index] as number;
    let last = first;
    while (index + 1 < sorted.length && sorted[index + 1] === last + 1) {
      index++;
      last = sorted[index] as number;
    }
    ranges.push(first === last ? `#${first}` : `#${first}–#${last}`);
    index++;
  }
  return ranges.join(', ');
}

export function bumpName(bump: Bump): string {
  return bump === 'none' ? 'no release' : bump;
}

/** The `owner/name` repository's GitHub URL, when the repo is known. */
export function repoUrl(record: ShiftRecord): string | null {
  return record.repo ? `https://github.com/${record.repo}` : null;
}

export function windowText(record: ShiftRecord): string {
  const { start, end, durationMs } = record.window;
  const endText = day(end) === day(start) ? clock(end) : `${day(end)} ${clock(end)}`;
  return `${day(start)} ${clock(start)} → ${endText} UTC (${formatDuration(durationMs)})`;
}

export function countsText(record: ShiftRecord): string {
  const c = record.counts;
  return [
    `${c.shipped} shipped`,
    `${c.refused} refused`,
    plural(c.prs, 'PR'),
    `${plural(c.overruled, 'label')} overruled`,
    plural(c.kills, 'kill'),
    plural(c.restarts, 'restart'),
    `Tirion ${usd(record.tirion.costUsd)}`,
  ].join(' · ');
}

/** One release as a table row, in plain text cells every format can use. */
export interface ReleaseRow {
  version: string;
  from: string;
  status: string;
  /** `#52–#75 (24)`. */
  prs: string;
  /** `24 PRs (#52–#75)`. */
  prsText: string;
  labelSaid: string;
  codeSaid: string;
  overruled: boolean;
  gate: string;
  tests: string;
  releasePr: { number: number; url: string } | null;
  releaseUrl: string | null;
  tag: string | null;
  time: string;
}

export function releaseRow(release: ReleaseRecord): ReleaseRow {
  return {
    version: `v${release.version}`,
    from: release.baseTag ?? `v${release.previousVersion}`,
    status: release.status,
    prs: release.prNumbers.length > 0 ? `${prRanges(release.prNumbers)} (${release.prNumbers.length})` : 'none',
    prsText: release.prNumbers.length > 0 ? `${plural(release.prNumbers.length, 'PR')} (${prRanges(release.prNumbers)})` : 'no PRs',
    labelSaid: bumpName(release.labelBump),
    codeSaid: bumpName(release.chosenBump),
    overruled: release.labelBump !== release.chosenBump,
    gate: release.gate ?? 'n/a',
    tests: release.tests,
    releasePr: release.releasePr,
    releaseUrl: release.releaseUrl,
    tag: release.tag,
    time: formatDuration(release.durationMs),
  };
}
