/** dashboard.html: one self-contained page, inline CSS, no scripts and no external requests. */
import { clock, countsText, escapeHtml, formatDuration, htmlWithCode, plural, releaseRow, usd, windowText, type ReleaseRow } from './format.ts';
import { headline, problemText, problemTitle, riskText, tirionText } from './narrative.ts';
import type { ShiftRecord } from './record.ts';

const CSS = `
:root{color-scheme:dark;--bg:#0D141D;--fg:#E6EDF3;--muted:#8B98A5;--line:#1E2A38;--panel:#111B26;--amber:#FFB020}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:960px;margin:0 auto;padding:28px 18px 48px}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:.92em}
a{color:var(--fg);text-decoration-color:var(--muted);text-underline-offset:3px}
h1{font-size:1.5rem;margin:.2rem 0 .3rem;font-weight:600}
h2{font-size:.8rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:2.2rem 0 .8rem;font-weight:600}
.eyebrow,.window,.note,footer{color:var(--muted);margin:0}
.lead{margin:.8rem 0 0}
.counts{display:flex;flex-wrap:wrap;gap:8px;list-style:none;padding:0;margin:1rem 0 0}
.counts li{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:6px 12px;color:var(--muted)}
.counts b{color:var(--fg);font-weight:600;margin-right:4px}
.counts .overruled b{color:var(--amber)}
.timeline{position:relative;margin:2.4rem 0 1.6rem;height:64px}
.track{position:absolute;left:0;right:0;top:30px;height:4px;background:var(--line);border-radius:2px}
.gap{position:absolute;top:26px;height:12px;background:repeating-linear-gradient(135deg,#2A3746 0 3px,transparent 3px 6px);border-radius:2px}
.mark{position:absolute;top:22px;width:2px;height:20px;margin-left:-1px;background:var(--fg)}
.mark span{position:absolute;left:4px;white-space:nowrap;font-size:11px;color:var(--muted)}
.mark.up span{top:-18px}.mark.down span{top:22px}
.mark.end span{left:auto;right:4px}
.mark.release{background:var(--fg)}
.mark.kill{background:var(--amber);width:4px;margin-left:-2px}
.mark.kill span{color:var(--amber)}
.mark.restart{background:var(--muted);top:26px;height:12px}
.axis{display:flex;justify-content:space-between;color:var(--muted);font-size:12px}
.legend{list-style:none;padding:0;margin:.6rem 0 0;color:var(--muted);font-size:13px;columns:2 220px}
.legend li{break-inside:avoid}
.legend .kill{color:var(--amber)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
th{color:var(--muted);font-weight:500;font-size:12px}
td.version{white-space:nowrap}
.overruled{color:var(--amber)}
.status-refused,.status-unfinished{color:var(--muted)}
ul.items{list-style:none;padding:0;margin:0}
ul.items li{padding:10px 12px;margin:0 0 8px;background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--line);border-radius:6px;overflow-wrap:anywhere}
ul.items li.risk{border-left-color:var(--amber)}
ul.items b{font-weight:600;margin-right:6px}
footer{margin-top:2.4rem;font-size:12px}
@media (max-width:640px){
  main{padding:20px 14px 40px}
  thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
  table,tbody,tr,td{display:block;width:100%}
  tr{border:1px solid var(--line);border-radius:8px;margin:0 0 10px;padding:4px 10px;background:var(--panel)}
  td{border:0;padding:4px 0;display:flex;gap:10px}
  td::before{content:attr(data-label);flex:0 0 7.5em;color:var(--muted);font-size:12px}
  .legend{columns:1}
}`;

const percent = (time: string, record: ShiftRecord): number => {
  const start = Date.parse(record.window.start);
  const span = Math.max(1, record.window.durationMs);
  return Math.min(100, Math.max(0, ((Date.parse(time) - start) / span) * 100));
};

const left = (value: number): string => `left:${value.toFixed(2)}%`;

interface Mark {
  at: string;
  kind: 'release' | 'kill' | 'restart';
  label: string;
  title: string;
}

function marks(record: ShiftRecord): Mark[] {
  const all: Mark[] = [
    ...record.releases.map((release) => ({
      at: release.endedAt,
      kind: 'release' as const,
      label: `v${release.version}`,
      title: `v${release.version} ${release.status} at ${clock(release.endedAt)} UTC`,
    })),
    ...record.kills.map((kill) => ({ at: kill.at, kind: 'kill' as const, label: 'kill', title: `Killed ${kill.exact ? 'at' : 'after'} ${clock(kill.at)} UTC: ${kill.cause}` })),
    ...record.restarts.map((restart) => ({ at: restart.at, kind: 'restart' as const, label: '', title: `Restarted at ${clock(restart.at)} UTC${restart.resumed ? `: ${restart.resumed}` : ''}` })),
  ];
  return all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function timeline(record: ShiftRecord): string {
  const items = marks(record);
  let labelled = 0;
  const markHtml = items
    .map((mark) => {
      const position = percent(mark.at, record);
      const side = mark.kind === 'kill' ? 'down' : labelled++ % 2 === 0 ? 'up' : 'down';
      const end = position > 85 ? ' end' : '';
      const label = mark.label ? `<span class="mono">${escapeHtml(mark.label)}</span>` : '';
      return `<div class="mark ${mark.kind} ${side}${end}" style="${left(position)}" title="${escapeHtml(mark.title)}">${label}</div>`;
    })
    .join('');
  const gaps = record.heartbeatGaps
    .map((gap) => {
      const from = percent(gap.from, record);
      return `<div class="gap" style="${left(from)};width:${Math.max(0.4, percent(gap.to, record) - from).toFixed(2)}%" title="No log line for ${formatDuration(gap.durationMs)} (${clock(gap.from)}–${clock(gap.to)} UTC)"></div>`;
    })
    .join('');
  const legend = items
    .map((mark) => `<li class="${mark.kind}"><span class="mono">${clock(mark.at)}</span> ${escapeHtml(mark.title.replace(/ at \d\d:\d\d UTC/, ''))}</li>`)
    .join('');
  const gapNote = record.heartbeatGaps.length > 0 ? `<li>Hatched: ${plural(record.heartbeatGaps.length, 'heartbeat gap')} longer than 10 min</li>` : '';
  const summary = `Shift timeline: ${plural(record.releases.length, 'release')}, ${plural(record.kills.length, 'kill')}, ${plural(record.restarts.length, 'restart')}`;
  return [
    `<div class="timeline" role="img" aria-label="${escapeHtml(summary)}"><div class="track"></div>${gaps}${markHtml}</div>`,
    `<div class="axis mono"><span>${clock(record.window.start)}</span><span>${clock(record.window.end)} UTC</span></div>`,
    `<ul class="legend">${legend}${gapNote}</ul>`,
  ].join('\n');
}

const link = (text: string, url: string | null): string => (url ? `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>` : escapeHtml(text));

function row(release: ReleaseRow): string {
  const said = release.overruled
    ? `<span class="overruled">${escapeHtml(release.labelSaid)} / ${escapeHtml(release.codeSaid)}</span>`
    : `${escapeHtml(release.labelSaid)} / ${escapeHtml(release.codeSaid)}`;
  const cells: [string, string, string?][] = [
    ['Version', escapeHtml(release.version), 'version mono'],
    ['From', `<span class="mono">${escapeHtml(release.from)}</span>`],
    ['Status', `<span class="status-${escapeHtml(release.status)}">${escapeHtml(release.status)}</span>`],
    ['PRs', escapeHtml(release.prs)],
    ['Label / code', said],
    ['Gate', escapeHtml(release.gate)],
    ['Tests', escapeHtml(release.tests)],
    ['Release PR', release.releasePr ? link(`#${release.releasePr.number}`, release.releasePr.url) : '—'],
    ['Release', release.releaseUrl ? link(`draft ${release.tag ?? release.version}`, release.releaseUrl) : '—'],
    ['Time', escapeHtml(release.time)],
  ];
  return `<tr>${cells.map(([label, html, cls]) => `<td data-label="${label}"${cls ? ` class="${cls}"` : ''}>${html}</td>`).join('')}</tr>`;
}

function releasesTable(record: ShiftRecord): string {
  if (record.releases.length === 0) {
    return '<p class="note">No releases this shift.</p>';
  }
  const head = ['Version', 'From', 'Status', 'PRs', 'Label said / code said', 'Gate', 'Tests', 'Release PR', 'Release', 'Time'];
  return `<table><thead><tr>${head.map((cell) => `<th scope="col">${cell}</th>`).join('')}</tr></thead><tbody>${record.releases.map((release) => row(releaseRow(release))).join('')}</tbody></table>`;
}

function list(items: string[], empty: string, cls = ''): string {
  return items.length === 0 ? `<p class="note">${empty}</p>` : `<ul class="items">${items.map((item) => `<li${cls ? ` class="${cls}"` : ''}>${item}</li>`).join('')}</ul>`;
}

export function renderDashboard(record: ShiftRecord): string {
  const c = record.counts;
  const counts: [string, string, string?][] = [
    [String(c.shipped), 'shipped'],
    [String(c.refused), 'refused'],
    [String(c.prs), 'PRs'],
    [String(c.overruled), c.overruled === 1 ? 'label overruled' : 'labels overruled', 'overruled'],
    [String(c.kills), c.kills === 1 ? 'kill' : 'kills'],
    [String(c.restarts), c.restarts === 1 ? 'restart' : 'restarts'],
    [usd(record.tirion.costUsd), 'Tirion'],
  ];
  const repo = record.repo ? ` · ${escapeHtml(record.repo)}` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ship Night · ${escapeHtml(record.name)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header>
<p class="eyebrow">Ship Night${repo}</p>
<h1>Morning report</h1>
<p class="window mono">${escapeHtml(windowText(record))}</p>
<p class="lead">${escapeHtml(headline(record))}</p>
<ul class="counts" aria-label="${escapeHtml(countsText(record))}">${counts.map(([value, label, cls]) => `<li${cls ? ` class="${cls}"` : ''}><b>${escapeHtml(value)}</b>${escapeHtml(label)}</li>`).join('')}</ul>
</header>
<section>
<h2>Timeline</h2>
${timeline(record)}
</section>
<section>
<h2>Releases</h2>
${releasesTable(record)}
</section>
<section>
<h2>Risky</h2>
${list(record.risks.map((risk) => htmlWithCode(riskText(risk))), 'Labels and code agreed on every PR.', 'risk')}
</section>
<section>
<h2>What went wrong</h2>
${list(record.problems.map((problem) => `<b>${escapeHtml(problemTitle(problem))}</b>${htmlWithCode(problemText(problem))}`), 'Nothing. A quiet night.')}
</section>
<section>
<h2>Tirion</h2>
<p>${escapeHtml(tirionText(record))} <span class="note">Total cost <b>${escapeHtml(usd(record.tirion.costUsd))}</b>.</span></p>
</section>
<footer>Generated from <span class="mono">runs/${escapeHtml(record.name)}</span> (night-shift.jsonl, supervisor.log, run folders). Times are UTC.</footer>
</main>
</body>
</html>
`;
}
