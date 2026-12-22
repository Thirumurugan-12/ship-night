/** Written sentences for the risky and "what went wrong" items, shared by the text-based formats. */
import { bumpName, clock, formatDuration, plural, usd } from './format.ts';
import type { PlugTranscript } from '../verify/runlog.ts';
import type { Kill, Placement, Problem, Risk, ShiftRecord } from './record.ts';

export function headline(record: ShiftRecord): string {
  const c = record.counts;
  const shipped = record.releases.filter((release) => release.status === 'shipped');
  const range = shipped.length > 0 ? `: ${shipped.map((release) => `v${release.version}`).join(', ')}` : '';
  const refused = c.refused > 0 ? `, ${c.refused} refused` : '';
  const wrong = record.problems.length > 0 ? `; ${plural(record.problems.length, 'thing')} went wrong` : '';
  return `${plural(c.shipped, 'release')} shipped${refused}${range}${wrong}.`;
}

export function riskText(risk: Risk): string {
  const reason = risk.pr.explanation ?? `labelled ${risk.pr.label}, but the code says ${risk.pr.evidence}`;
  return `v${risk.version}: PR #${risk.pr.number} "${risk.pr.title}" was ${reason}. The label implied ${bumpName(risk.labelBump)}; shipped as ${bumpName(risk.chosenBump)}.`;
}

/** The compact form for chat messages. */
export function riskShort(risk: Risk): string {
  return `v${risk.version}: PR #${risk.pr.number} "${risk.pr.title}" labelled ${risk.pr.label}, code says ${risk.pr.evidence}: shipped ${bumpName(risk.chosenBump)}, not ${bumpName(risk.labelBump)} (overruled).`;
}

export function placementText(placement: Placement): string {
  if (placement.kind === 'during') {
    return `during v${placement.version}${placement.step ? ` at ${placement.step}` : ''}`;
  }
  if (placement.after && placement.before) {
    return `between releases, after v${placement.after} shipped and before v${placement.before} started`;
  }
  if (placement.after) {
    return `after the last release (v${placement.after})`;
  }
  return placement.before ? `before the first release (v${placement.before})` : 'with no release in flight';
}

function killText(kill: Kill): string {
  const at = `${kill.exact ? 'at' : 'after'} ${clock(kill.at)} UTC`;
  const back = kill.downtimeMs === null ? ' It did not start again.' : ` It was back ${formatDuration(kill.downtimeMs)} later.`;
  const safe = kill.placement.kind === 'between' ? ' Nothing was half-done.' : '';
  return `Killed ${at} (${kill.cause}), ${placementText(kill.placement)}.${safe}${back}`;
}

/** One sentence for several kills; the dashboard timeline still marks each one. */
function killsText(kills: readonly Kill[]): string {
  if (kills.length === 1 && kills[0]) {
    return killText(kills[0]);
  }
  const during = kills.flatMap((kill) => (kill.placement.kind === 'during' ? [`v${kill.placement.version}`] : []));
  const where = [
    during.length > 0 ? `${during.length} during a release (${[...new Set(during)].join(', ')})` : null,
    during.length < kills.length ? `${kills.length - during.length} between releases` : null,
  ].filter(Boolean).join(' and ');
  const causes = new Map<string, number>();
  for (const kill of kills) {
    const cause = kill.cause.replace(/ after .*$/, '');
    causes.set(cause, (causes.get(cause) ?? 0) + 1);
  }
  const downtimes = kills.map((kill) => kill.downtimeMs).filter((ms): ms is number => ms !== null);
  const back = downtimes.length === kills.length ? ` Back within ${formatDuration(Math.max(...downtimes))} each time.` : '';
  const causeText = [...causes].map(([cause, count]) => `${count}× ${cause}`).join('; ');
  return `Killed ${kills.length} times, ${where}: ${causeText}.${back}`;
}

export function problemText(problem: Problem): string {
  switch (problem.kind) {
    case 'kill':
      return killsText(problem.kills);
    case 'refused':
      return `v${problem.version} was refused: ${problem.reason}.${problem.shippedLater ? ' It shipped on a later attempt.' : ''}`;
    case 'slow': {
      const timeouts = problem.timeouts > 0 ? ` ${plural(problem.timeouts, 'GitHub request')} timed out and had to be retried.` : '';
      const steps = problem.steps
        .slice(0, 3)
        .map((step) => `${step.step} ${formatDuration(step.durationMs)}`)
        .join(', ');
      const slowest = steps === '' ? '' : ` Slowest steps: ${steps}.`;
      return `v${problem.version} took ${formatDuration(problem.durationMs)} (a typical release took ${formatDuration(problem.typicalMs)}).${timeouts}${slowest}`;
    }
    case 'gaps': {
      const { longest } = problem;
      const during = longest.version ? `, during v${longest.version}` : '';
      return `Heartbeat gaps: the log went quiet for up to ${formatDuration(longest.durationMs)} (${clock(longest.from)}–${clock(longest.to)} UTC${during}); ${plural(problem.gaps.length, 'gap')} longer than the 10-minute heartbeat.`;
    }
    case 'timeouts':
      return `${plural(problem.count, 'GitHub request')} timed out and had to be retried, e.g. ${problem.example}.`;
    case 'unfinished':
      return `v${problem.version}${problem.prNumber === null ? '' : ` (PR #${problem.prNumber})`} was started ${plural(problem.attempts, 'time')} and never finished.`;
    case 'issues': {
      const groups = problem.groups.map((group) => `${group.count > 1 ? `${group.count}× ` : ''}"${group.example}"`).join('; ');
      return `${plural(problem.groups.reduce((sum, group) => sum + group.count, 0), problem.level)} in the log: ${groups}.`;
    }
    case 'plug':
      return plugText(problem.transcripts);
  }
}

const plugCounts = (transcript: PlugTranscript): string =>
  transcript.counts.length > 0 ? transcript.counts.map((count) => `${count.label} ${count.value}`).join(', ') : 'no counts';

const releasePrs = (transcript: PlugTranscript): number => transcript.counts.find((count) => count.label === 'release PRs')?.value ?? 0;

/** The plug script's verdicts: the first FAIL, why it was wrong when a later recount says so, and the final word. */
export function plugText(transcripts: readonly PlugTranscript[]): string {
  const failed = transcripts.find((transcript) => transcript.verdict === 'FAIL');
  const final = transcripts.at(-1);
  if (!failed || !final) {
    return 'The plug script printed no FAIL.';
  }
  const what = `${failed.release ? `${failed.release}: ` : ''}${plugCounts(failed)}`;
  if (final.verdict !== 'PASS') {
    return `The plug script printed FAIL (${what}) in ${failed.name} and has not passed since; the last count, in ${final.name}, says ${plugCounts(final)}.`;
  }
  // The recount names the PRs it left out; when the FAIL counted exactly that many more, those were the extra ones.
  const stale = final.ignored.flatMap((line) => (/history was rewritten/.test(line) ? [/^ignored PR (#\d+)/.exec(line)?.[1] ?? ''] : [])).filter(Boolean);
  const why = stale.length > 0 && releasePrs(failed) - releasePrs(final) === stale.length
    ? `: it counted stale PR ${stale.join(', ')} from rewritten history as a second release PR`
    : '';
  return `The plug script first printed FAIL (${what}) in ${failed.name}${why}. After the fix it passes: PASS (${plugCounts(final)}) in ${final.name}. kill -9 duplicated nothing.`;
}

/** Short title for a problem, for lists that show a label before the sentence. */
export function problemTitle(problem: Problem): string {
  const titles: Record<Problem['kind'], string> = {
    kill: 'Kill',
    refused: 'Refused',
    slow: 'Slow release',
    gaps: 'Heartbeat gaps',
    timeouts: 'GitHub timeouts',
    unfinished: 'Unfinished',
    issues: problem.kind === 'issues' && problem.level === 'error' ? 'Errors' : 'Warnings',
    plug: 'Plug check',
  };
  return titles[problem.kind];
}

export function tirionText(record: ShiftRecord): string {
  const { sessions, costUsd, durationMs } = record.tirion;
  return `Tirion: ${plural(sessions, 'session')}, ${usd(costUsd)}, ${formatDuration(durationMs)} of work.`;
}
