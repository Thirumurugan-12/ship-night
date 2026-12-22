/** discord.md: one Discord message, which Discord caps at 2000 characters. */
import { clock, formatDuration, plural, releaseRow, repoUrl, usd } from './format.ts';
import { headline, problemText, riskShort } from './narrative.ts';
import type { ShiftRecord } from './record.ts';

export const DISCORD_MAX_CHARS = 2000;

/** Keeps text from pinging anyone or turning into markdown links Discord would embed. */
export function escapeDiscord(text: string): string {
  return text.replace(/@(everyone|here)/g, '@\u200b$1').replace(/<(https?:)/g, '‹$1');
}

interface Detail {
  releases: 'full' | 'short';
  /** Max risky and problem items shown; the rest are counted. */
  items: number;
  /** Max characters per item. */
  itemChars: number;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function section(title: string, lines: string[], detail: Detail, empty: string): string[] {
  if (lines.length === 0) {
    return [`**${title}**`, `- ${empty}`];
  }
  const shown = lines.slice(0, detail.items).map((line) => `- ${clip(line, detail.itemChars)}`);
  const more = lines.length > shown.length ? [`- …and ${lines.length - shown.length} more`] : [];
  return [`**${title}**`, ...shown, ...more];
}

function compose(record: ShiftRecord, detail: Detail): string {
  const rows = record.releases.map(releaseRow);
  const releaseLines =
    detail.releases === 'full'
      ? rows.map((row) => {
          const said = row.overruled ? `label ${row.labelSaid} → **${row.codeSaid}** (overruled)` : row.codeSaid;
          const pr = row.releasePr ? ` · PR #${row.releasePr.number}` : '';
          return `- \`${row.version}\` ${row.status}, ${row.prsText}, ${said}${pr} · ${row.time}`;
        })
      : [`- ${rows.map((row) => `\`${row.version}\`${row.status === 'shipped' ? '' : ` (${row.status})`}`).join(', ')}`];
  const base = repoUrl(record);
  const links = [base ? `Releases: <${base}/releases>` : null, `Dashboard: \`runs/${record.name}/report/dashboard.html\``].filter(Boolean).join(' · ');
  return [
    `**Ship Night ${record.window.start.slice(0, 10)}**: ${escapeDiscord(headline(record))}`,
    `${clock(record.window.start)}–${clock(record.window.end)} UTC (${formatDuration(record.window.durationMs)}) · ${plural(record.counts.prs, 'PR')} · ${plural(record.counts.restarts, 'restart')} · Tirion ${usd(record.tirion.costUsd)}`,
    '',
    '**Releases**',
    ...(rows.length > 0 ? releaseLines.map(escapeDiscord) : ['- None.']),
    '',
    ...section('Risky', record.risks.map((risk) => escapeDiscord(riskShort(risk))), detail, 'Labels and code agreed on every PR.'),
    '',
    ...section('What went wrong', record.problems.map((problem) => escapeDiscord(problemText(problem))), detail, 'Nothing. A quiet night.'),
    '',
    links,
  ].join('\n');
}

const LEVELS: Detail[] = [
  { releases: 'full', items: 20, itemChars: 400 },
  { releases: 'full', items: 8, itemChars: 220 },
  { releases: 'short', items: 8, itemChars: 200 },
  { releases: 'short', items: 6, itemChars: 160 },
  { releases: 'short', items: 4, itemChars: 120 },
];

/** The most detailed version that fits, trimmed hard as a last resort. */
export function renderDiscord(record: ShiftRecord): string {
  for (const detail of LEVELS) {
    const text = compose(record, detail);
    if (text.length <= DISCORD_MAX_CHARS) {
      return text;
    }
  }
  return clip(compose(record, LEVELS.at(-1) as Detail), DISCORD_MAX_CHARS);
}
