/**
 * Sends the morning brief to one webhook (MORNING_WEBHOOK_URL), once per brief.
 *
 * Slack (hooks.slack.com) gets `{"text": mrkdwn}`; Discord (discord.com, discordapp.com) gets
 * `{"content": …}` within its 2000 characters; any other https URL gets `{"text": markdown}`.
 * The URL is a secret: nothing here logs or returns it. A delivery that fails never fails the
 * release; it is reported as `brief delivery failed: <status>`.
 */
import { findEffect, recordEffect, replaceEffect, type EffectTarget } from '../ledger/effects.js';
import type { Ledger } from '../ledger/store.js';

/** The ledger effect that remembers a brief was sent (or tried), so a restart never sends it again. */
export const BRIEF_DELIVERY_EFFECT = 'brief_delivery';
export const DISCORD_LIMIT = 2000;
export const DISCORD_TAIL = '…(full brief in reports/morning.md)';
export const DELIVERY_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;
/** Recorded before the POST: a kill mid-request must not lead to a second POST after the restart. */
const SENDING = 'sending';

export type WebhookKind = 'slack' | 'discord' | 'webhook';

/** The slice of the global `fetch` this module uses; tests inject their own. */
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number }>;

export interface DeliveryResult {
  ok: boolean;
  kind: WebhookKind;
  /** `HTTP 200`, `HTTP 500`, `timeout after 10 s`, `network error (TypeError)` or why nothing was sent. */
  status: string;
  /** POSTs made (0 to 2). */
  attempts: number;
}

const KIND_NAMES: Record<WebhookKind, string> = { slack: 'Slack', discord: 'Discord', webhook: 'webhook' };

/** Which payload a URL gets, from its host; null for anything that is not an https URL. */
export function webhookKind(url: string): WebhookKind | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'hooks.slack.com') {
    return 'slack';
  }
  return host === 'discord.com' || host === 'discordapp.com' ? 'discord' : 'webhook';
}

/** The brief's Markdown in Slack mrkdwn: headings and `**bold**` become `*bold*`, links `<url|text>`. */
export function toSlackMrkdwn(markdown: string): string {
  return markdown
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .split('\n')
    .map(slackHeading)
    .join('\n')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .split('\n')
    .map(slackLinks)
    .join('\n');
}

const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;

/** `# Title` … `###### Title` (one to six `#`, then whitespace) → `*Title*`; any other line unchanged. */
function slackHeading(line: string): string {
  let hashes = 0;
  while (line[hashes] === '#') hashes++;
  if (hashes < 1 || hashes > 6 || !WHITESPACE.test(line.charAt(hashes))) return line;
  const title = line.slice(hashes).trimStart();
  return LINE_TERMINATOR.test(title) ? line : `*${title}*`;
}

/** Every `[text](http(s)://url)` link in one line (no `]` in the text, no `)` or whitespace in the url) → `<url|text>`. */
function slackLinks(line: string): string {
  let out = '';
  let copied = 0;
  let open = line.indexOf('[');
  while (open >= 0) {
    const close = line.indexOf(']', open + 1);
    if (close < 0) break;
    const urlStart = close + 2;
    const scheme = line[close + 1] !== '(' ? 0 : line.startsWith('https://', urlStart) ? 8 : line.startsWith('http://', urlStart) ? 7 : 0;
    let end = urlStart + scheme;
    while (end < line.length && line[end] !== ')' && !WHITESPACE.test(line.charAt(end))) end++;
    if (close > open + 1 && scheme > 0 && end > urlStart + scheme && line[end] === ')') {
      out += `${line.slice(copied, open)}<${line.slice(urlStart, end)}|${line.slice(open + 1, close)}>`;
      copied = end + 1;
      open = line.indexOf('[', copied);
    } else {
      // Any `[` before `close` shares this `](url)` tail, so it fails the same way.
      open = line.indexOf('[', close + 1);
    }
  }
  return out + line.slice(copied);
}

/** The brief within Discord's limit; a cut brief ends with a pointer to the full one. */
export function trimForDiscord(markdown: string, limit = DISCORD_LIMIT): string {
  if (markdown.length <= limit) {
    return markdown;
  }
  const room = limit - DISCORD_TAIL.length - 1;
  const cut = markdown.slice(0, room);
  const lineEnd = cut.lastIndexOf('\n');
  return `${lineEnd > room / 2 ? cut.slice(0, lineEnd) : cut}\n${DISCORD_TAIL}`;
}

export function briefPayload(kind: WebhookKind, markdown: string): Record<string, string> {
  switch (kind) {
    case 'slack':
      return { text: toSlackMrkdwn(markdown) };
    case 'discord':
      return { content: trimForDiscord(markdown) };
    case 'webhook':
      return { text: markdown };
  }
}

export interface PostOptions {
  fetch: FetchLike;
  timeoutMs?: number;
  retryDelayMs?: number;
}

type Attempt = { kind: 'status'; status: number } | { kind: 'timeout' } | { kind: 'network'; name: string };

async function postOnce(url: string, body: string, options: PostOptions): Promise<Attempt> {
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Attempt>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timeout' });
    }, timeoutMs);
  });
  const request = options
    .fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: controller.signal })
    .then((response): Attempt => ({ kind: 'status', status: response.status }))
    // Only the error's class: its message can carry the URL.
    .catch((error: unknown): Attempt => (controller.signal.aborted ? { kind: 'timeout' } : { kind: 'network', name: error instanceof Error ? error.name : 'error' }));
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const describeAttempt = (attempt: Attempt, timeoutMs: number): string => {
  switch (attempt.kind) {
    case 'status':
      return `HTTP ${attempt.status}`;
    case 'timeout':
      return `timeout after ${Math.round(timeoutMs / 1000)} s`;
    case 'network':
      return `network error (${attempt.name})`;
  }
};

/**
 * POSTs the brief once, and once more after a network error or a 5xx. A timeout is not retried:
 * the first request may still land, and a brief must not arrive twice.
 */
export async function postBrief(url: string, markdown: string, options: PostOptions): Promise<DeliveryResult> {
  const kind = webhookKind(url);
  if (kind === null) {
    return { ok: false, kind: 'webhook', status: 'not an https URL, nothing sent', attempts: 0 };
  }
  const body = JSON.stringify(briefPayload(kind, markdown));
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
  let attempt = await postOnce(url, body, options);
  let attempts = 1;
  if (attempt.kind === 'network' || (attempt.kind === 'status' && attempt.status >= 500)) {
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? RETRY_DELAY_MS));
    attempt = await postOnce(url, body, options);
    attempts = 2;
  }
  const ok = attempt.kind === 'status' && attempt.status >= 200 && attempt.status < 300;
  return { ok, kind, status: describeAttempt(attempt, timeoutMs), attempts };
}

export interface DeliverOptions extends PostOptions {
  ledger: Ledger;
  repo: string;
  version: string;
  /** MORNING_WEBHOOK_URL; undefined means the brief stays on disk. */
  url: string | undefined;
  markdown: string;
  /** Receives each log line (never the URL); `warning` marks a failed delivery. */
  log: (message: string, warning: boolean) => void;
}

/** What the brief step records about the delivery; undefined when no webhook is configured. */
export type DeliveryOutcome = string | undefined;

/**
 * Delivers the brief of one release at most once, whatever the restarts: the ledger's
 * `brief_delivery` effect is written before the POST (`sending`) and updated with the outcome. A
 * restart that finds it sends nothing, including after a kill mid-request (a webhook has no remote
 * to check, so "maybe delivered" is better than "delivered twice").
 */
export async function deliverBriefOnce(options: DeliverOptions): Promise<DeliveryOutcome> {
  const { ledger, url, log } = options;
  if (!url) {
    return undefined;
  }
  const target: EffectTarget = { repo: options.repo, version: options.version, type: BRIEF_DELIVERY_EFFECT };
  const recorded = findEffect(ledger, target);
  if (recorded) {
    const was = recorded.externalId === SENDING ? 'was interrupted mid-request; it may have arrived' : recorded.externalId;
    log(`brief for v${options.version} not sent again (${was})`, false);
    return recorded.externalId === SENDING ? 'brief delivery interrupted, not resent' : recorded.externalId;
  }
  recordEffect(ledger, target, SENDING);
  const result = await postBrief(url, options.markdown, options);
  const name = KIND_NAMES[result.kind];
  const outcome = result.ok ? `brief delivered to ${name} (${result.status})` : `brief delivery failed: ${result.status}`;
  replaceEffect(ledger, target, outcome);
  log(result.ok ? outcome : `${outcome} (${name}); the release is not affected`, !result.ok);
  return outcome;
}
