/** slack.json: a Block Kit message. Slack allows 50 blocks, 150 characters in a header, 3000 in a section. */
import { countsText, releaseRow, repoUrl, windowText, type ReleaseRow } from './format.ts';
import { headline, problemText, problemTitle, riskText, tirionText } from './narrative.ts';
import type { ShiftRecord } from './record.ts';

export const SLACK_MAX_BLOCKS = 50;
const HEADER_MAX = 150;
const SECTION_MAX = 3000;

type TextObject = { type: 'plain_text' | 'mrkdwn'; text: string; emoji?: boolean };
export type SlackBlock =
  | { type: 'header'; text: TextObject }
  | { type: 'section'; text: TextObject }
  | { type: 'context'; elements: TextObject[] }
  | { type: 'divider' };

export interface SlackMessage {
  text: string;
  blocks: SlackBlock[];
}

/** Slack's three control characters in mrkdwn. */
export function escapeSlack(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const link = (url: string | null, text: string): string => (url ? `<${url}|${escapeSlack(text)}>` : escapeSlack(text));
const section = (text: string): SlackBlock => ({ type: 'section', text: { type: 'mrkdwn', text: clip(text, SECTION_MAX) } });

function releaseText(row: ReleaseRow): string {
  const said = row.overruled ? `label said *${row.labelSaid}*, code said *${row.codeSaid}* (overruled)` : `label said ${row.labelSaid}, code said ${row.codeSaid}`;
  const links = [row.releasePr ? link(row.releasePr.url, `release PR #${row.releasePr.number}`) : null, row.releaseUrl ? link(row.releaseUrl, 'draft release') : null]
    .filter((item): item is string => item !== null)
    .join(' · ');
  return [
    `*\`${row.version}\`* ${escapeSlack(row.status)} from \`${escapeSlack(row.from)}\` · ${escapeSlack(row.prsText)} · ${escapeSlack(said)}`,
    `Gate ${escapeSlack(row.gate)} · tests ${escapeSlack(row.tests)} · ${escapeSlack(row.time)}${links ? ` · ${links}` : ''}`,
  ].join('\n');
}

const bullets = (lines: string[], empty: string): string => (lines.length > 0 ? lines.map((line) => `• ${line}`).join('\n') : empty);

export function renderSlack(record: ShiftRecord): SlackMessage {
  const date = record.window.start.slice(0, 10);
  const fixed: SlackBlock[] = [
    { type: 'header', text: { type: 'plain_text', text: clip(`Ship Night ${date}: ${headline(record)}`, HEADER_MAX), emoji: true } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: escapeSlack(`${record.repo ?? record.name} · ${windowText(record)} · ${countsText(record)}`) }] },
  ];
  const tail: SlackBlock[] = [
    { type: 'divider' },
    section(`*Risky*\n${bullets(record.risks.map((risk) => escapeSlack(riskText(risk))), 'Labels and code agreed on every PR.')}`),
    section(`*What went wrong*\n${bullets(record.problems.map((problem) => `*${escapeSlack(problemTitle(problem))}:* ${escapeSlack(problemText(problem))}`), 'Nothing. A quiet night.')}`),
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${escapeSlack(tirionText(record))}${repoUrl(record) ? ` · ${link(`${repoUrl(record)}/releases`, 'all releases')}` : ''} · report: \`runs/${escapeSlack(record.name)}/report/\`` }],
    },
  ];
  const room = SLACK_MAX_BLOCKS - fixed.length - tail.length;
  const rows = record.releases.map(releaseRow);
  const shown = rows.length <= room ? rows : rows.slice(0, room - 1);
  const releases = shown.map((row) => section(releaseText(row)));
  if (shown.length < rows.length) {
    releases.push(section(`…and ${rows.length - shown.length} more release(s); see the dashboard.`));
  }
  return { text: `Ship Night ${date}: ${headline(record)}`, blocks: [...fixed, ...releases, ...tail] };
}
