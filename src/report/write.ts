/** Loads one run folder and writes every report format into `<run>/report/`, all from the same record. */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderDashboard } from './dashboard.ts';
import { renderDiscord } from './discord.ts';
import { renderEmail } from './email.ts';
import { loadShift } from './load.ts';
import type { ShiftRecord } from './record.ts';
import { renderSlack } from './slack.ts';
import { renderVoiceNote } from './voice.ts';

export const REPORT_FILES = ['dashboard.html', 'slack.json', 'discord.md', 'digest.eml', 'voice-note.txt'] as const;
export type ReportFile = (typeof REPORT_FILES)[number];

export function renderAll(record: ShiftRecord): Record<ReportFile, string> {
  return {
    'dashboard.html': renderDashboard(record),
    'slack.json': `${JSON.stringify(renderSlack(record), null, 2)}\n`,
    'discord.md': renderDiscord(record),
    'digest.eml': renderEmail(record),
    'voice-note.txt': renderVoiceNote(record),
  };
}

export interface WrittenReport {
  record: ShiftRecord;
  dir: string;
  files: string[];
}

/** Copies the written dashboard (one self-contained page) to `dest`, e.g. `docs/morning-brief.html`. */
export function publishDashboard(written: WrittenReport, dest: string): string {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(written.dir, 'dashboard.html'), dest);
  return dest;
}

export function writeReport(runDir: string): WrittenReport {
  const record = loadShift(runDir);
  const dir = join(runDir, 'report');
  mkdirSync(dir, { recursive: true });
  const rendered = renderAll(record);
  const files = REPORT_FILES.map((file) => {
    const path = join(dir, file);
    writeFileSync(path, rendered[file]);
    return path;
  });
  return { record, dir, files };
}
