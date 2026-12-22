/**
 * The typed record of one shift (one run folder), the single source every report format renders.
 *
 * Every file in src/report imports its siblings by their `.ts` names and the rest of src only for
 * types, so `node scripts/report.ts` runs it under Node's type stripping without a build.
 */
import type { ChangeLevel } from '../classification.js';
import type { PlugTranscript } from '../verify/runlog.ts';

export type Bump = 'major' | 'minor' | 'patch' | 'none';

export type ReleaseStatus = 'shipped' | 'refused' | 'unfinished';

export interface ReportPr {
  number: number;
  title: string;
  url: string;
  label: ChangeLevel;
  evidence: ChangeLevel;
  final: ChangeLevel;
  /** The API evidence disagreed with the label and won. */
  overruled: boolean;
  /** Scout's explanation of the disagreement, when there was one. */
  explanation: string | null;
  removed: string[];
  added: string[];
  changed: string[];
}

export interface TirionSession {
  sessionId: string | null;
  step: string | null;
  at: string;
  costUsd: number;
  durationMs: number;
}

export interface StepTiming {
  step: string;
  durationMs: number;
}

/** One run folder's work on a release; a release killed and re-planned can have several. */
export interface ReleaseAttempt {
  runDir: string;
  startedAt: string;
  endedAt: string;
  outcome: ReleaseStatus;
  refusal: string | null;
}

export interface ReleaseRecord {
  version: string;
  previousVersion: string;
  baseTag: string | null;
  status: ReleaseStatus;
  startedAt: string;
  endedAt: string;
  /** Wall time summed over the attempts. */
  durationMs: number;
  attempts: ReleaseAttempt[];
  prs: ReportPr[];
  prNumbers: number[];
  /** The bump the PR titles alone would have given. */
  labelBump: Bump;
  /** The bump the crew chose from the API evidence. */
  chosenBump: Bump;
  /** Scout's reason for the version. */
  bumpReason: string;
  releasePr: { number: number; url: string } | null;
  gate: string | null;
  issuesBefore: number | null;
  issuesAfter: number | null;
  repairRounds: number | null;
  tests: 'pass' | 'fail' | 'not run';
  tag: string | null;
  releaseUrl: string | null;
  /** Refusal reasons of earlier (or the final) attempts. */
  refusals: string[];
  tirion: TirionSession[];
  /** Steps of the slowest attempt, slowest first. */
  steps: StepTiming[];
  /** GitHub requests that timed out (and were retried) while this release was in flight. */
  githubTimeouts: number;
}

/** Where an interruption fell relative to the releases. */
export type Placement =
  | { kind: 'during'; version: string; step: string | null }
  | { kind: 'between'; after: string | null; before: string | null };

export interface Kill {
  at: string;
  /** False when the time is the killed process's last log line, not the kill itself. */
  exact: boolean;
  cause: string;
  source: 'supervisor' | 'events';
  placement: Placement;
  /** From the kill to the next process start; null when nothing started again. */
  downtimeMs: number | null;
}

export interface Restart {
  at: string;
  /** What the new process said it picked up, e.g. `resumed v2.1.0 at step 6 of 8 (prover.verify)`. */
  resumed: string | null;
}

export interface HeartbeatGap {
  from: string;
  to: string;
  durationMs: number;
  /** The release in flight during the gap. */
  version: string | null;
  /** The log line that broke the silence. */
  endedBy: string;
}

export interface EventIssue {
  at: string;
  level: 'error' | 'warning';
  agent: string;
  status: string;
  message: string;
  version: string | null;
}

/** A PR whose label the API evidence overruled. */
export interface Risk {
  version: string;
  pr: ReportPr;
  labelBump: Bump;
  chosenBump: Bump;
}

export type Problem =
  | { kind: 'kill'; kills: Kill[] }
  | { kind: 'refused'; version: string; reason: string; shippedLater: boolean }
  | { kind: 'slow'; version: string; durationMs: number; typicalMs: number; timeouts: number; steps: StepTiming[] }
  | { kind: 'gaps'; gaps: HeartbeatGap[]; longest: HeartbeatGap }
  | { kind: 'timeouts'; count: number; example: string }
  | { kind: 'unfinished'; version: string; prNumber: number | null; attempts: number }
  | { kind: 'issues'; level: 'error' | 'warning'; groups: { count: number; example: string }[] }
  /** The plug script's counts (transcript-*.txt), in order, when at least one printed FAIL. */
  | { kind: 'plug'; transcripts: PlugTranscript[] };

export interface ShiftCounts {
  shipped: number;
  refused: number;
  unfinished: number;
  /** PRs in shipped releases. */
  prs: number;
  overruled: number;
  kills: number;
  restarts: number;
  errors: number;
  warnings: number;
  githubTimeouts: number;
}

export interface ShiftRecord {
  /** The run folder's name, e.g. `6h-run-2026-12-21`. */
  name: string;
  repo: string | null;
  window: { start: string; end: string; durationMs: number };
  releases: ReleaseRecord[];
  kills: Kill[];
  restarts: Restart[];
  /** Silences in one process's log longer than the heartbeat interval (plus grace). */
  heartbeatGaps: HeartbeatGap[];
  issues: EventIssue[];
  tirion: { sessions: number; costUsd: number; durationMs: number };
  counts: ShiftCounts;
  risks: Risk[];
  problems: Problem[];
}

/** SPEC: a heartbeat line every 10 minutes. */
export const HEARTBEAT_MS = 10 * 60_000;
/** A silence counts as a gap past the heartbeat interval plus this grace. */
export const GAP_GRACE_MS = 30_000;
/** A release is slow when it takes longer than this and three times the typical release. */
export const SLOW_RELEASE_MS = 15 * 60_000;
