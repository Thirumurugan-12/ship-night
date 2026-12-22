import { describe, expect, it } from 'vitest';
import { renderDashboard } from '../../src/report/dashboard.js';
import { DISCORD_MAX_CHARS, escapeDiscord, renderDiscord } from '../../src/report/discord.js';
import { EMAIL_FROM, EMAIL_TO, emailSubject, encodeHeader, quotedPrintable, renderEmail, rfc5322Date } from '../../src/report/email.js';
import { escapeHtml, formatDuration, htmlWithCode, prRanges } from '../../src/report/format.js';
import type { ShiftRecord } from '../../src/report/record.js';
import { escapeSlack, renderSlack, SLACK_MAX_BLOCKS, type SlackBlock } from '../../src/report/slack.js';
import { countWords } from '../../src/report/speech.js';
import { renderVoiceNote, VOICE_MAX_WORDS, VOICE_MIN_WORDS } from '../../src/report/voice.js';
import { dryRun, hostile, huge, sixHour } from './runs.js';

const real: [string, ShiftRecord][] = [
  ['6h run', sixHour()],
  ['dry run', dryRun()],
];

function decodeQuotedPrintable(text: string): string {
  const joined = text.replace(/=\r\n/g, '');
  const bytes: number[] = [];
  for (let index = 0; index < joined.length; index++) {
    const char = joined[index] as string;
    if (char === '=') {
      bytes.push(parseInt(joined.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(...Buffer.from(char, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n');
}

interface ParsedEmail {
  headers: Record<string, string>;
  parts: { type: string; body: string }[];
}

function parseEmail(eml: string): ParsedEmail {
  const [head = '', body = ''] = eml.split('\r\n\r\n', 2).length === 2 ? [eml.slice(0, eml.indexOf('\r\n\r\n')), eml.slice(eml.indexOf('\r\n\r\n') + 4)] : [];
  const headers = Object.fromEntries(head.split('\r\n').map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
  const boundary = /boundary="([^"]+)"/.exec(headers['Content-Type'] ?? '')?.[1] ?? '';
  const parts = body
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const split = part.indexOf('\r\n\r\n');
      const type = /Content-Type: ([^;\r\n]+)/.exec(part.slice(0, split))?.[1] ?? '';
      return { type, body: decodeQuotedPrintable(part.slice(split + 4).replace(/\r\n$/, '')) };
    });
  return { headers, parts };
}

const sectionTexts = (blocks: SlackBlock[]): string[] => blocks.flatMap((block) => (block.type === 'section' ? [block.text.text] : []));

describe('dashboard.html', () => {
  it.each(real)('%s: is one self-contained page with the required sections', (_, record) => {
    const html = renderDashboard(record);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(html).not.toMatch(/<script|<link|<img|<iframe|@import|url\(/i);
    expect(html).not.toMatch(/\ssrc=/);
    for (const heading of ['Timeline', 'Releases', 'Risky', 'What went wrong', 'Tirion']) {
      expect(html).toContain(`<h2>${heading}</h2>`);
    }
    expect(html).toContain('background:var(--bg)');
    expect(html).toContain('--bg:#0D141D;--fg:#E6EDF3');
    expect(html).toContain('max-width:960px');
    expect(html).toContain('@media (max-width:640px)');
    expect(html.match(/<tr>/g)?.length).toBe(record.releases.length + 1);
  });

  it('marks every release, the kill in amber and the restart on the timeline', () => {
    const html = renderDashboard(sixHour());
    expect(html.match(/class="mark release/g)).toHaveLength(6);
    expect(html.match(/class="mark kill/g)).toHaveLength(1);
    expect(html.match(/class="mark restart/g)).toHaveLength(1);
    expect(html).toContain('.mark.kill{background:var(--amber)');
    expect(html).toContain('<span class="overruled">patch / major</span>');
    expect(html).toContain('href="https://github.com/Thirumurugan-12/ufo/pull/83"');
    expect(html).toContain('href="https://github.com/Thirumurugan-12/ufo/releases/tag/untagged-a6ddae2fa72bcb51d3e9"');
    expect(html).toContain('<b>$1.28</b>');
    expect(html).toContain('between releases, after v2.0.0 shipped and before v2.1.0 started');
  });

  it('uses amber only for overruled labels and kills', () => {
    const css = /<style>([\s\S]*)<\/style>/.exec(renderDashboard(sixHour()))?.[1] ?? '';
    const amberRules = css.split('}').filter((rule) => rule.includes('var(--amber)')).map((rule) => rule.split('{')[0]?.trim());
    expect(amberRules.every((selector) => /overruled|kill|\.risk/.test(selector ?? ''))).toBe(true);
    expect(css.match(/#FFB020/g)).toHaveLength(1);
  });

  it('escapes HTML from the data', () => {
    const html = renderDashboard(hostile());
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>bold</b>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;bold&lt;/b&gt;');
    expect(html).toContain('<title>Ship Night · evil&lt;run&gt;</title>');
  });

  it('says so when nothing happened', () => {
    const record = { ...sixHour(), releases: [], risks: [], problems: [], kills: [], restarts: [], heartbeatGaps: [] };
    const html = renderDashboard(record);
    expect(html).toContain('No releases this shift.');
    expect(html).toContain('Nothing. A quiet night.');
  });
});

describe('slack.json', () => {
  it.each(real)('%s: is valid Block Kit JSON within Slack limits', (_, record) => {
    const message = JSON.parse(JSON.stringify(renderSlack(record))) as ReturnType<typeof renderSlack>;
    expect(message.blocks.length).toBeLessThanOrEqual(SLACK_MAX_BLOCKS);
    expect(message.blocks[0]?.type).toBe('header');
    const header = message.blocks[0];
    expect(header?.type === 'header' && header.text.text.length <= 150).toBe(true);
    expect(sectionTexts(message.blocks).every((text) => text.length <= 3000)).toBe(true);
    expect(message.blocks.filter((block) => block.type === 'context').length).toBeGreaterThanOrEqual(1);
    expect(message.text.length).toBeGreaterThan(0);
  });

  it('has one section per release plus Risky and What went wrong', () => {
    const sections = sectionTexts(renderSlack(sixHour()).blocks);
    expect(sections.filter((text) => text.startsWith('*`v'))).toHaveLength(6);
    expect(sections.find((text) => text.startsWith('*Risky*'))).toContain('PR #81');
    const wrong = sections.find((text) => text.startsWith('*What went wrong*')) ?? '';
    expect(wrong).toContain('between releases');
    expect(wrong).toContain('55 min');
    expect(wrong).toContain('up to 17 min');
    expect(sections.join('\n')).toContain('<https://github.com/Thirumurugan-12/ufo/pull/83|release PR #83>');
  });

  it('stays under 50 blocks with many releases and escapes control characters', () => {
    const many = renderSlack(huge());
    expect(many.blocks).toHaveLength(SLACK_MAX_BLOCKS);
    expect(sectionTexts(many.blocks).some((text) => text.includes('more release(s)'))).toBe(true);
    const text = JSON.stringify(renderSlack(hostile()));
    expect(text).not.toContain('<script>');
    expect(text).toContain('&lt;script&gt;');
    expect(escapeSlack('a & <b>')).toBe('a &amp; &lt;b&gt;');
  });
});

describe('discord.md', () => {
  it.each(real)('%s: fits one Discord message with every section', (_, record) => {
    const text = renderDiscord(record);
    expect(text.length).toBeLessThanOrEqual(DISCORD_MAX_CHARS);
    for (const section of ['**Releases**', '**Risky**', '**What went wrong**']) {
      expect(text).toContain(section);
    }
    expect(text.split('\n').at(-1)).toMatch(/^Releases: <https:\/\/github.com\/Thirumurugan-12\/ufo\/releases> · Dashboard:/);
  });

  it('names the planted breaking change and the real problems', () => {
    const text = renderDiscord(sixHour());
    expect(text).toContain('v2.0.0: PR #81 "fix: tidy query helpers" labelled fix, code says breaking: shipped major, not patch (overruled).');
    expect(text).toContain('between releases');
    expect(text).toContain('v2.1.1 took 55 min');
    expect(text).toContain('up to 17 min');
  });

  it('trims a huge shift to the limit and defuses mentions', () => {
    expect(renderDiscord(huge()).length).toBeLessThanOrEqual(DISCORD_MAX_CHARS);
    expect(renderDiscord(hostile())).not.toContain('@everyone');
    expect(escapeDiscord('<https://x>')).toBe('‹https://x>');
  });
});

describe('digest.eml', () => {
  it.each(real)('%s: is an RFC 5322 multipart/alternative message', (_, record) => {
    const eml = renderEmail(record);
    expect(eml.replace(/\r\n/g, '')).not.toContain('\n');
    expect(eml.split('\r\n').every((line) => line.length <= 998)).toBe(true);
    const { headers, parts } = parseEmail(eml);
    expect(headers).toMatchObject({ From: EMAIL_FROM, To: EMAIL_TO, 'MIME-Version': '1.0' });
    expect(headers.Subject).toBe(emailSubject(record));
    expect(headers.Subject).toContain(record.window.start.slice(0, 10));
    expect(headers.Subject).toContain(`${record.counts.shipped} releases shipped`);
    expect(headers.Date).toMatch(/^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
    expect(headers['Content-Type']).toMatch(/^multipart\/alternative; boundary=/);
    expect(parts.map((part) => part.type)).toEqual(['text/plain', 'text/html']);
  });

  it('carries the same story in both parts', () => {
    const { parts } = parseEmail(renderEmail(sixHour()));
    const [text, html] = parts.map((part) => part.body);
    for (const body of [text, html]) {
      expect(body).toContain('PR #81');
      expect(body).toContain('between releases');
      expect(body).toContain('55 min');
      expect(body).toContain('17 min');
      expect(body).toContain('$1.28');
    }
    expect(text).toContain('label said patch, code said major (OVERRULED)');
    expect(html).toContain('<html lang="en">');
  });

  it('escapes HTML in the HTML part', () => {
    const html = parseEmail(renderEmail(hostile())).parts[1]?.body ?? '';
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('encodes quoted-printable, headers and dates', () => {
    const encoded = quotedPrintable(`${'a'.repeat(100)} = é \ntrailing `);
    expect(encoded.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    expect(encoded).toContain('=3D');
    expect(encoded).toContain('=C3=A9');
    expect(encoded.endsWith('trailing=20')).toBe(true);
    expect(decodeQuotedPrintable(encoded)).toBe(`${'a'.repeat(100)} = é \ntrailing `);
    expect(encodeHeader('plain')).toBe('plain');
    expect(encodeHeader('café')).toBe(`=?UTF-8?B?${Buffer.from('café').toString('base64')}?=`);
    expect(rfc5322Date('2026-12-21T15:55:30.305Z')).toBe('Mon, 21 Dec 2026 15:55:30 +0000');
  });
});

describe('voice-note.txt', () => {
  it.each(real)('%s: is 30 to 45 seconds of plain spoken sentences', (_, record) => {
    const text = renderVoiceNote(record);
    expect(countWords(text)).toBeGreaterThanOrEqual(VOICE_MIN_WORDS);
    expect(countWords(text)).toBeLessThanOrEqual(VOICE_MAX_WORDS);
    expect(text).not.toMatch(/\d/);
    expect(text).not.toMatch(/[`*#<>_[\]$]/);
  });

  it('speaks the planted breaking change and the real problems', () => {
    const text = renderVoiceNote(sixHour());
    expect(text).toContain('two point oh point oh');
    expect(text).toContain('pull request eighty-one was labelled a fix');
    expect(text).toContain('overruled the label');
    expect(text).toContain('killed once, at twelve fifty-four, between releases');
    expect(text).toContain('took fifty-five minutes');
    expect(text).toContain('GitHub timed out twice');
    expect(text).toContain('up to seventeen minutes');
    expect(text).toContain('one dollar twenty-eight');
  });

  it('stays within budget for a huge shift and handles a quiet one', () => {
    expect(countWords(renderVoiceNote(huge()))).toBeLessThanOrEqual(VOICE_MAX_WORDS);
    const quiet = { ...sixHour(), risks: [], problems: [], kills: [] };
    const text = renderVoiceNote(quiet);
    expect(text).toContain('Nothing went wrong');
    expect(text).toContain('Every release passed its tests and the SonarQube gate.');
  });
});

describe('format helpers', () => {
  it('escapes and formats', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(htmlWithCode('uses `a<b>`')).toBe('uses <code>a&lt;b&gt;</code>');
    expect(formatDuration(5_000)).toBe('5 s');
    expect(formatDuration(55 * 60_000)).toBe('55 min');
    expect(formatDuration(120 * 60_000)).toBe('2 h');
    expect(formatDuration(167 * 60_000)).toBe('2 h 47 min');
    expect(prRanges([5, 3, 4, 9, 9])).toBe('#3–#5, #9');
  });
});
