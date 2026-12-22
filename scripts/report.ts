/**
 * The morning report in five formats from one run folder:
 *
 *   npm run report -- runs/<name>
 *
 * writes runs/<name>/report/{dashboard.html,slack.json,discord.md,digest.eml,voice-note.txt}.
 * With `--publish` it also copies that dashboard to docs/morning-brief.html, the page judges open.
 * Nothing is sent anywhere. Runs with Node's type stripping (src/report imports by `.ts` names).
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { publishDashboard, writeReport } from '../src/report/write.ts';

const PUBLISHED = join(import.meta.dirname, '..', 'docs', 'morning-brief.html');

function main(argv: readonly string[]): number {
  const publish = argv.includes('--publish');
  const args = argv.filter((arg) => arg !== '--publish');
  const target = args[0];
  if (!target || args.length > 1 || target.startsWith('-')) {
    process.stderr.write('usage: npm run report -- runs/<name> [--publish]\n');
    return 2;
  }
  const dir = resolve(target);
  if (!existsSync(dir)) {
    process.stderr.write(`report: ${target} does not exist\n`);
    return 1;
  }
  try {
    const written = writeReport(dir);
    const { record, files } = written;
    const c = record.counts;
    process.stdout.write(`${record.name}: ${c.shipped} shipped, ${c.refused} refused, ${record.risks.length} risky, ${record.problems.length} problem(s)\n`);
    for (const file of files) {
      process.stdout.write(`  wrote ${file}\n`);
    }
    if (publish) {
      process.stdout.write(`  published ${publishDashboard(written, PUBLISHED)}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`report: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
