import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_DELIVERY_EFFECT,
  briefPayload,
  deliverBriefOnce,
  DISCORD_LIMIT,
  DISCORD_TAIL,
  postBrief,
  toSlackMrkdwn,
  trimForDiscord,
  webhookKind,
  type DeliverOptions,
  type FetchLike,
} from '../../src/brief/deliver.js';
import { findEffect, recordEffect } from '../../src/ledger/effects.js';
import { openLedger, type Ledger } from '../../src/ledger/store.js';

const SLACK = 'https://hooks.slack.com/services/T000/B000/sekrit-token';
const DISCORD = 'https://discord.com/api/webhooks/123/sekrit-token';
const GENERIC = 'https://example.test/hooks/sekrit-token';
const BRIEF = '# Morning brief\n\n## Shipping\n\n- **v2.1.2** from v2.1.1: [PR #102](https://github.com/o/r/pull/102) & <done>\n';

type Call = { url: string; body: unknown; signal: AbortSignal };

/** A fetch that answers each call from `responses` in turn: a status, an error to throw, or 'hang'. */
function scripted(...responses: (number | Error | 'hang')[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as unknown, signal: init.signal });
    const next = responses[calls.length - 1] ?? 200;
    if (next === 'hang') {
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve({ status: next });
  };
  return { fetch, calls };
}

describe('payloads', () => {
  it('picks the payload from the host, and refuses anything but https', () => {
    expect(webhookKind(SLACK)).toBe('slack');
    expect(webhookKind(DISCORD)).toBe('discord');
    expect(webhookKind('https://discordapp.com/api/webhooks/1/x')).toBe('discord');
    expect(webhookKind(GENERIC)).toBe('webhook');
    expect(webhookKind('http://hooks.slack.com/x')).toBeNull();
    expect(webhookKind('not a url')).toBeNull();
  });

  it('turns the brief into Slack mrkdwn', () => {
    expect(toSlackMrkdwn(BRIEF)).toBe(
      '*Morning brief*\n\n*Shipping*\n\n- *v2.1.2* from v2.1.1: <https://github.com/o/r/pull/102|PR #102> &amp; &lt;done&gt;\n',
    );
    expect(briefPayload('slack', BRIEF)).toEqual({ text: toSlackMrkdwn(BRIEF) });
    expect(briefPayload('webhook', BRIEF)).toEqual({ text: BRIEF });
  });

  it("trims to Discord's 2000 characters with a pointer to the full brief", () => {
    expect(trimForDiscord(BRIEF)).toBe(BRIEF);
    const long = Array.from({ length: 300 }, (_, index) => `- line ${index} of a long brief`).join('\n');
    const trimmed = trimForDiscord(long);
    expect(trimmed.length).toBeLessThanOrEqual(DISCORD_LIMIT);
    expect(trimmed.endsWith(`of a long brief\n${DISCORD_TAIL}`)).toBe(true);
    expect(trimForDiscord('x'.repeat(5000))).toBe(`${'x'.repeat(DISCORD_LIMIT - DISCORD_TAIL.length - 1)}\n${DISCORD_TAIL}`);
    expect((briefPayload('discord', long).content ?? '').length).toBeLessThanOrEqual(DISCORD_LIMIT);
  });
});

describe('postBrief', () => {
  it('sends Slack JSON once', async () => {
    const { fetch, calls } = scripted(200);
    await expect(postBrief(SLACK, BRIEF, { fetch })).resolves.toEqual({ ok: true, kind: 'slack', status: 'HTTP 200', attempts: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ text: toSlackMrkdwn(BRIEF) });
  });

  it('sends Discord content trimmed to the limit', async () => {
    const { fetch, calls } = scripted(204);
    const long = 'a line of brief\n'.repeat(400);
    await expect(postBrief(DISCORD, long, { fetch })).resolves.toMatchObject({ ok: true, kind: 'discord', status: 'HTTP 204' });
    const content = (calls[0]?.body as { content: string }).content;
    expect(content.length).toBeLessThanOrEqual(DISCORD_LIMIT);
    expect(content.endsWith(DISCORD_TAIL)).toBe(true);
  });

  it('sends {"text": markdown} to any other https URL', async () => {
    const { fetch, calls } = scripted(200);
    await expect(postBrief(GENERIC, BRIEF, { fetch })).resolves.toMatchObject({ ok: true, kind: 'webhook' });
    expect(calls[0]?.body).toEqual({ text: BRIEF });
  });

  it('retries once after a 5xx or a network error, not after a 4xx', async () => {
    const fiveHundred = scripted(500, 200);
    await expect(postBrief(GENERIC, BRIEF, { fetch: fiveHundred.fetch, retryDelayMs: 0 })).resolves.toEqual({ ok: true, kind: 'webhook', status: 'HTTP 200', attempts: 2 });
    const twice = scripted(503, 502);
    await expect(postBrief(GENERIC, BRIEF, { fetch: twice.fetch, retryDelayMs: 0 })).resolves.toMatchObject({ ok: false, status: 'HTTP 502', attempts: 2 });
    const network = scripted(new TypeError(`fetch failed for ${GENERIC}`), new TypeError('fetch failed'));
    await expect(postBrief(GENERIC, BRIEF, { fetch: network.fetch, retryDelayMs: 0 })).resolves.toMatchObject({ ok: false, status: 'network error (TypeError)', attempts: 2 });
    const notFound = scripted(404);
    await expect(postBrief(GENERIC, BRIEF, { fetch: notFound.fetch, retryDelayMs: 0 })).resolves.toMatchObject({ ok: false, status: 'HTTP 404', attempts: 1 });
  });

  it('gives up after the timeout without a second POST (the first may still land)', async () => {
    const { fetch, calls } = scripted('hang');
    await expect(postBrief(GENERIC, BRIEF, { fetch, timeoutMs: 20, retryDelayMs: 0 })).resolves.toEqual({ ok: false, kind: 'webhook', status: 'timeout after 0 s', attempts: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal.aborted).toBe(true);
  });

  it('uses a 10 s timeout by default', async () => {
    vi.useFakeTimers();
    try {
      const { fetch } = scripted('hang');
      const pending = postBrief(GENERIC, BRIEF, { fetch });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toMatchObject({ ok: false, status: 'timeout after 10 s' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing to a URL that is not https', async () => {
    const { fetch, calls } = scripted(200);
    await expect(postBrief('http://example.test/hook', BRIEF, { fetch })).resolves.toMatchObject({ ok: false, attempts: 0 });
    expect(calls).toHaveLength(0);
  });
});

describe('deliverBriefOnce', () => {
  let dir: string;
  let ledger: Ledger;
  let lines: { message: string; warning: boolean }[];

  const options = (fetch: FetchLike, url = SLACK): DeliverOptions => ({
    ledger,
    repo: 'o/r',
    version: '2.1.2',
    url,
    markdown: BRIEF,
    fetch,
    retryDelayMs: 0,
    log: (message, warning) => lines.push({ message, warning }),
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sn-deliver-'));
    ledger = openLedger(join(dir, 'ledger.db'));
    lines = [];
  });

  afterEach(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does nothing without a URL', async () => {
    const { fetch, calls } = scripted(200);
    await expect(deliverBriefOnce({ ...options(fetch), url: undefined })).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(lines).toEqual([]);
  });

  it('delivers, records it in the ledger and logs the kind and status, never the URL', async () => {
    const { fetch } = scripted(200);
    await expect(deliverBriefOnce(options(fetch))).resolves.toBe('brief delivered to Slack (HTTP 200)');
    expect(lines).toEqual([{ message: 'brief delivered to Slack (HTTP 200)', warning: false }]);
    expect(findEffect(ledger, { repo: 'o/r', version: '2.1.2', type: BRIEF_DELIVERY_EFFECT })?.externalId).toBe('brief delivered to Slack (HTTP 200)');
  });

  it('records and warns about a failure without throwing', async () => {
    const { fetch, calls } = scripted(500, 500);
    await expect(deliverBriefOnce(options(fetch, DISCORD))).resolves.toBe('brief delivery failed: HTTP 500');
    expect(calls).toHaveLength(2);
    expect(lines).toEqual([{ message: 'brief delivery failed: HTTP 500 (Discord); the release is not affected', warning: true }]);
  });

  it('does not send again after a restart, whatever the first outcome was', async () => {
    const first = scripted(200);
    await deliverBriefOnce(options(first.fetch));
    ledger.close();
    ledger = openLedger(join(dir, 'ledger.db'));
    const second = scripted(200);
    await expect(deliverBriefOnce(options(second.fetch))).resolves.toBe('brief delivered to Slack (HTTP 200)');
    expect(second.calls).toHaveLength(0);
    expect(lines.at(-1)).toEqual({ message: 'brief for v2.1.2 not sent again (brief delivered to Slack (HTTP 200))', warning: false });
  });

  it('does not resend a delivery a kill interrupted mid-request', async () => {
    recordEffect(ledger, { repo: 'o/r', version: '2.1.2', type: BRIEF_DELIVERY_EFFECT }, 'sending');
    const { fetch, calls } = scripted(200);
    await expect(deliverBriefOnce(options(fetch))).resolves.toBe('brief delivery interrupted, not resent');
    expect(calls).toHaveLength(0);
    expect(lines[0]?.message).toContain('was interrupted mid-request');
  });

  it('never puts the URL or its token in a log line or the outcome', async () => {
    const outcomes = [
      await deliverBriefOnce({ ...options(scripted(new TypeError(`connect ECONNREFUSED ${GENERIC}`), new TypeError(GENERIC)).fetch, GENERIC), version: '1.0.0' }),
      await deliverBriefOnce({ ...options(scripted('hang').fetch, DISCORD), version: '1.0.1', timeoutMs: 10 }),
      await deliverBriefOnce({ ...options(scripted(200).fetch, SLACK), version: '1.0.2' }),
    ];
    expect(outcomes).toEqual([
      'brief delivery failed: network error (TypeError)',
      'brief delivery failed: timeout after 0 s',
      'brief delivered to Slack (HTTP 200)',
    ]);
    const text = JSON.stringify(lines);
    for (const url of [SLACK, DISCORD, GENERIC]) {
      expect(text).not.toContain(url);
    }
    expect(text).not.toContain('sekrit');
  });
});
