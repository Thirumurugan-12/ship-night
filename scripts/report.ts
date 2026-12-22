/**
 * The morning report in five formats from one run folder:
 *
 *   npm run report -- runs/<name>
 *
 * writes runs/<name>/report/{dashboard.html,slack.json,discord.md,digest.eml,voice-note.txt}.
 * Nothing is sent anywhere. Runs with Node's type stripping (src/report imports by `.ts` names).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeReport } from '../src/report/write.ts';

function main(args: readonly string[]): number {
  const target = args[0];
  if (!target || args.length > 1 || target.startsWith('-')) {
    process.stderr.write('usage: npm run report -- runs/<name>\n');
    return 2;
  }
  const dir = resolve(target);
  if (!existsSync(dir)) {
    process.stderr.write(`report: ${target} does not exist\n`);
    return 1;
  }
  try {
    const { record, files } = writeReport(dir);
    const c = record.counts;
    process.stdout.write(`${record.name}: ${c.shipped} shipped, ${c.refused} refused, ${record.risks.length} risky, ${record.problems.length} problem(s)\n`);
    for (const file of files) {
      process.stdout.write(`  wrote ${file}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`report: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
