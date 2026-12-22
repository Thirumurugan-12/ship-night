/** digest.eml: an RFC 5322 message, multipart/alternative (text and HTML), written to disk, never sent. */
import { countsText, escapeHtml, htmlWithCode, plural, releaseRow, repoUrl, usd, windowText } from './format.ts';
import { headline, problemText, problemTitle, riskText, tirionText } from './narrative.ts';
import type { ShiftRecord } from './record.ts';

export const EMAIL_FROM = 'Ship Night <ship-night@localhost>';
export const EMAIL_TO = 'team@localhost';
const CRLF = '\r\n';

/** Quoted-printable (RFC 2045): UTF-8 bytes, lines of at most 76 characters, CRLF line ends. */
export function quotedPrintable(text: string): string {
  return text
    .replace(/\r\n|\r/g, '\n')
    .split('\n')
    .map((line) => {
      const bytes = Buffer.from(line, 'utf8');
      const tokens = [...bytes].map((byte, index) => {
        const last = index === bytes.length - 1;
        const plain = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
        return plain ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      });
      const out: string[] = [];
      let current = '';
      for (const token of tokens) {
        if (current.length + token.length > 75) {
          out.push(`${current}=`);
          current = '';
        }
        current += token;
      }
      out.push(current);
      return out.join(CRLF);
    })
    .join(CRLF);
}

/** RFC 2047 encoded-word for a header that is not plain ASCII. */
export function encodeHeader(value: string): string {
  return /^[\x20-\x7E]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/** RFC 5322 date: `Mon, 21 Dec 2026 15:55:30 +0000`. */
export function rfc5322Date(iso: string): string {
  return new Date(iso).toUTCString().replace('GMT', '+0000');
}

export function emailSubject(record: ShiftRecord): string {
  const c = record.counts;
  const refused = c.refused > 0 ? `, ${c.refused} refused` : '';
  const wrong = record.problems.length > 0 ? `, ${plural(record.problems.length, 'problem')}` : '';
  return `Ship Night ${record.window.start.slice(0, 10)}: ${plural(c.shipped, 'release')} shipped${refused}${wrong}`;
}

function textBody(record: ShiftRecord): string {
  const releases = record.releases.map((release) => {
    const row = releaseRow(release);
    const said = row.overruled ? `label said ${row.labelSaid}, code said ${row.codeSaid} (OVERRULED)` : `label said ${row.labelSaid}, code said ${row.codeSaid}`;
    const links = [row.releasePr ? `PR #${row.releasePr.number} ${row.releasePr.url}` : null, row.releaseUrl ? `draft release ${row.releaseUrl}` : null].filter(Boolean);
    return [`- ${row.version} ${row.status} (from ${row.from}), ${row.prsText}, ${said}`, `  gate ${row.gate}, tests ${row.tests}, ${row.time}`, ...links.map((item) => `  ${item}`)].join('\n');
  });
  const bullets = (lines: string[], empty: string): string[] => (lines.length > 0 ? lines.map((line) => `- ${line}`) : [`- ${empty}`]);
  return [
    `Ship Night morning report${record.repo ? ` for ${record.repo}` : ''}`,
    windowText(record),
    countsText(record),
    '',
    headline(record),
    '',
    'RELEASES',
    ...(releases.length > 0 ? releases : ['- None.']),
    '',
    'RISKY',
    ...bullets(record.risks.map(riskText), 'Labels and code agreed on every PR.'),
    '',
    'WHAT WENT WRONG',
    ...bullets(record.problems.map((problem) => `${problemTitle(problem)}: ${problemText(problem)}`), 'Nothing. A quiet night.'),
    '',
    tirionText(record),
    `Full report: runs/${record.name}/report/dashboard.html`,
    '',
  ].join('\n');
}

const STYLE = {
  body: 'margin:0;padding:24px;background:#0D141D;color:#E6EDF3;font:15px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif',
  muted: 'color:#8B98A5',
  h2: 'font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8B98A5;margin:24px 0 8px',
  cell: 'padding:6px 8px;border-bottom:1px solid #1E2A38;text-align:left;vertical-align:top',
  mono: 'font-family:ui-monospace,Menlo,Consolas,monospace',
  amber: 'color:#FFB020',
  link: 'color:#E6EDF3',
};

function htmlBody(record: ShiftRecord): string {
  const a = (url: string, text: string): string => `<a href="${escapeHtml(url)}" style="${STYLE.link}">${escapeHtml(text)}</a>`;
  const rows = record.releases
    .map((release) => {
      const row = releaseRow(release);
      const said = `${escapeHtml(row.labelSaid)} / ${escapeHtml(row.codeSaid)}`;
      const cells = [
        `<span style="${STYLE.mono}">${escapeHtml(row.version)}</span>`,
        escapeHtml(row.status),
        escapeHtml(row.prs),
        row.overruled ? `<span style="${STYLE.amber}">${said}</span>` : said,
        `${escapeHtml(row.gate)} / ${escapeHtml(row.tests)}`,
        row.releasePr ? a(row.releasePr.url, `#${row.releasePr.number}`) : '—',
        row.releaseUrl ? a(row.releaseUrl, 'draft') : '—',
      ];
      return `<tr>${cells.map((cell) => `<td style="${STYLE.cell}">${cell}</td>`).join('')}</tr>`;
    })
    .join('');
  const head = ['Version', 'Status', 'PRs', 'Label / code', 'Gate / tests', 'PR', 'Release'].map((cell) => `<th style="${STYLE.cell};${STYLE.muted};font-weight:500">${cell}</th>`).join('');
  const list = (items: string[], empty: string): string =>
    `<ul style="padding-left:18px;margin:0">${(items.length > 0 ? items : [escapeHtml(empty)]).map((item) => `<li style="margin:0 0 6px">${item}</li>`).join('')}</ul>`;
  const base = repoUrl(record);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(emailSubject(record))}</title></head>
<body style="${STYLE.body}"><div style="max-width:720px;margin:0 auto">
<p style="${STYLE.muted};margin:0">Ship Night${record.repo ? ` · ${escapeHtml(record.repo)}` : ''}</p>
<h1 style="font-size:20px;margin:4px 0">${escapeHtml(headline(record))}</h1>
<p style="${STYLE.muted};margin:0">${escapeHtml(windowText(record))}<br>${escapeHtml(countsText(record))}</p>
<h2 style="${STYLE.h2}">Releases</h2>
<table style="border-collapse:collapse;width:100%;font-size:14px"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>
<h2 style="${STYLE.h2}">Risky</h2>
${list(record.risks.map((risk) => `<span style="${STYLE.amber}">overruled</span> ${htmlWithCode(riskText(risk))}`), 'Labels and code agreed on every PR.')}
<h2 style="${STYLE.h2}">What went wrong</h2>
${list(record.problems.map((problem) => `<b>${escapeHtml(problemTitle(problem))}:</b> ${htmlWithCode(problemText(problem))}`), 'Nothing. A quiet night.')}
<p>${escapeHtml(tirionText(record))} Total <b>${escapeHtml(usd(record.tirion.costUsd))}</b>.</p>
<p style="${STYLE.muted};font-size:12px">${base ? `${a(`${base}/releases`, 'All releases')} · ` : ''}Full report: runs/${escapeHtml(record.name)}/report/dashboard.html</p>
</div></body></html>
`;
}

export function renderEmail(record: ShiftRecord): string {
  const boundary = `=_ship-night_${record.name.replace(/[^A-Za-z0-9]/g, '')}_alt`;
  const part = (type: string, body: string): string[] => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=utf-8`,
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(body),
  ];
  return [
    `From: ${EMAIL_FROM}`,
    `To: ${EMAIL_TO}`,
    `Subject: ${encodeHeader(emailSubject(record))}`,
    `Date: ${rfc5322Date(record.window.end)}`,
    `Message-ID: <ship-night.${record.name.replace(/[^A-Za-z0-9.-]/g, '')}@localhost>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    'This is a multipart message in MIME format.',
    ...part('text/plain', textBody(record)),
    ...part('text/html', htmlBody(record)),
    `--${boundary}--`,
    '',
  ].join(CRLF);
}
