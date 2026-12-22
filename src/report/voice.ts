/** voice-note.txt: a 30–45 second script (about 75–112 words at 150 words a minute), numbers spelled out. */
import type { Problem, ShiftRecord } from './record.ts';
import { countWords, numberWords, spokenClock, spokenDuration, spokenUsd, spokenVersion } from './speech.ts';

export const VOICE_MIN_WORDS = 75;
export const VOICE_MAX_WORDS = 112;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function ordinalWords(value: number): string {
  const words = numberWords(value);
  const irregular: Record<string, string> = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
  let start = words.length;
  while (start > 0 && /[a-z]/.test(words.charAt(start - 1))) start--;
  if (start === words.length) return words;
  const last = words.slice(start);
  return words.slice(0, start) + (irregular[last] ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`));
}

const times = (count: number): string => (count === 1 ? 'once' : count === 2 ? 'twice' : `${numberWords(count)} times`);
const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Half-hour precision: `about six and a half hours`. */
function spokenSpan(ms: number): string {
  const halves = Math.round(ms / 1_800_000);
  if (halves < 2) {
    return spokenDuration(ms);
  }
  const hours = Math.floor(halves / 2);
  return `about ${numberWords(hours)}${halves % 2 === 1 ? ' and a half' : ''} ${hours === 1 && halves % 2 === 0 ? 'hour' : 'hours'}`;
}

function killSentence(record: ShiftRecord): string | null {
  const first = record.kills[0];
  if (!first) {
    return null;
  }
  const where = first.placement.kind === 'between' ? 'between releases' : `in the middle of ${spokenVersion(first.placement.version)}`;
  const back = first.downtimeMs === null ? 'It did not come back.' : `It was back in ${spokenDuration(first.downtimeMs)}.`;
  if (record.kills.length === 1) {
    return `The crew was killed once, at ${spokenClock(first.at)}, ${where}. ${back}`;
  }
  // Several kills: say how many, not each one.
  const midway = record.kills.filter((kill) => kill.placement.kind === 'during').length;
  const share = midway === record.kills.length ? 'all' : numberWords(midway);
  return `The crew was killed ${times(record.kills.length)}, ${share} of them mid-release, and each time picked up where it stopped.`;
}

function problemSentence(problem: Problem, record: ShiftRecord): string | null {
  switch (problem.kind) {
    case 'kill':
      return null;
    case 'refused':
      return `Version ${spokenVersion(problem.version)} was refused${problem.shippedLater ? ', then shipped on a later attempt' : ' and still needs you'}.`;
    case 'slow': {
      const name = spokenVersion(problem.version);
      const subject = record.releases.at(-1)?.version === problem.version ? `The last release, ${name},` : `Release ${name}`;
      const why = problem.timeouts > 0
        ? `because GitHub timed out ${times(problem.timeouts)}`
        : problem.steps[0]
          ? `mostly waiting in ${problem.steps[0].step.replace(/^\w+\./, '').replaceAll('_', ' ')}`
          : 'for reasons the log does not say';
      return `${subject} took ${spokenDuration(problem.durationMs)}, not ${spokenDuration(problem.typicalMs)}, ${why}.`;
    }
    case 'gaps':
      return `The log went quiet for up to ${spokenDuration(problem.longest.durationMs)}.`;
    case 'timeouts':
      return `GitHub timed out ${times(problem.count)}.`;
    case 'unfinished':
      return `Version ${spokenVersion(problem.version)} was started but never finished.`;
    case 'issues': {
      const count = problem.groups.reduce((sum, group) => sum + group.count, 0);
      return `There ${count === 1 ? 'was' : 'were'} ${numberWords(count)} ${problem.level}${count === 1 ? '' : 's'} in the log; the dashboard has them.`;
    }
    case 'plug':
      return problem.transcripts.at(-1)?.verdict === 'PASS'
        ? 'The pull-the-plug count failed at first, then passed after the fix.'
        : 'The pull-the-plug count failed, and nothing has passed it since.';
  }
}

interface Sentence {
  text: string;
  /** 0 is always said; higher numbers are dropped first when the script runs long. */
  priority: number;
}

function sentences(record: ShiftRecord): Sentence[] {
  const start = record.window.start;
  const date = `${MONTHS[Number(start.slice(5, 7)) - 1] ?? ''} the ${ordinalWords(Number(start.slice(8, 10)))}`;
  const shipped = record.releases.filter((release) => release.status === 'shipped');
  const c = record.counts;
  const refused = c.refused > 0 ? `, and refused ${numberWords(c.refused)}` : '';
  const out: Sentence[] = [
    { text: `Ship Night report for ${date}.`, priority: 0 },
    {
      text: `Over ${spokenSpan(record.window.durationMs)}, the crew shipped ${numberWords(c.shipped)} ${c.shipped === 1 ? 'release' : 'releases'} from ${numberWords(c.prs)} pull ${c.prs === 1 ? 'request' : 'requests'}${refused}.`,
      priority: 0,
    },
  ];
  const [top, ...others] = record.risks;
  if (top) {
    const what = top.pr.removed.length > 0 ? 'removes a public export' : top.pr.changed.length > 0 ? 'changes a public export' : 'adds to the public API';
    out.push({
      text: `Check ${spokenVersion(top.version)} first: pull request ${numberWords(top.pr.number)} was labelled ${top.pr.label === 'fix' ? 'a fix' : top.pr.label} but ${what}, so the crew overruled the label and made it ${top.chosenBump}.`,
      priority: 0,
    });
  }
  if (others.length > 0) {
    out.push({ text: `${capitalise(numberWords(others.length))} more ${others.length === 1 ? 'label was' : 'labels were'} overruled.`, priority: 3 });
  }
  const kill = killSentence(record);
  if (kill) {
    out.push({ text: kill, priority: 1 });
  }
  const priorities: Record<Problem['kind'], number> = { kill: 1, slow: 1, gaps: 1, refused: 2, timeouts: 2, unfinished: 3, issues: 4, plug: 2 };
  let slowSeen = false;
  for (const problem of record.problems) {
    const text = problemSentence(problem, record);
    if (text) {
      // The first slow release is the story; any others are detail.
      out.push({ text, priority: problem.kind === 'slow' && slowSeen ? 3 : priorities[problem.kind] });
      slowSeen ||= problem.kind === 'slow';
    }
  }
  if (record.problems.length === 0) {
    out.push({ text: 'Nothing went wrong, which is suspicious, but there it is.', priority: 0 });
  }
  const gatesOk = shipped.length > 0 && shipped.every((release) => release.gate === 'OK' && release.tests === 'pass');
  if (gatesOk) {
    out.push({ text: 'Every release passed its tests and the SonarQube gate.', priority: 5 });
  }
  out.push({
    text: `Tirion cost ${spokenUsd(record.tirion.costUsd)}${c.shipped > 0 ? `, and the ${c.shipped === 1 ? 'draft is' : 'drafts are'} waiting for you to publish` : ''}.`,
    priority: 0,
  });
  return out;
}

/** Sentences by priority while they fit the word budget, read in their natural order. */
export function renderVoiceNote(record: ShiftRecord): string {
  const all = sentences(record);
  const keep = new Set<Sentence>();
  let words = 0;
  for (const sentence of [...all].sort((a, b) => a.priority - b.priority)) {
    const count = countWords(sentence.text);
    if (sentence.priority === 0 || words + count <= VOICE_MAX_WORDS) {
      keep.add(sentence);
      words += count;
    }
  }
  return `${all.filter((sentence) => keep.has(sentence)).map((sentence) => sentence.text).join(' ')}\n`;
}
