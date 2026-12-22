/**
 * The breaking-change drill: `npm run drill` (`node scripts/drill.ts`).
 *
 * Runs every case in src/drill/cases.ts through the same API extraction, comparison and
 * classification Scout uses, prints one line per case and a summary, saves the result to
 * reports/drill.json, and exits 1 if Ship Night chose the wrong bump for any case.
 *
 * Runs with Node's type stripping. The modules under ../src import each other by their `.js`
 * names (as tsc's NodeNext output needs), so a resolve hook maps a relative `.js` specifier that
 * does not exist to its `.ts` source.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
      const target = new URL(specifier, context.parentURL);
      if (!existsSync(fileURLToPath(target))) {
        return nextResolve(specifier.replace(/\.js$/, '.ts'), context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { formatResult, formatSummary, runDrill } = await import('../src/drill/run.ts');

const report = runDrill();
for (const result of report.results) {
  console.log(formatResult(result));
}
console.log(formatSummary(report));

const reportPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'reports', 'drill.json');
mkdirSync(dirname(reportPath), { recursive: true });
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`saved ${reportPath}`);

process.exitCode = report.correct === report.total ? 0 : 1;
