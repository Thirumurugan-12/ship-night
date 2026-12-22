/**
 * Offline verifier: re-reads published run logs and checks the claims the README makes about them.
 * No keys, no network, no model.
 *
 *   npm run verify                          every folder under runs/ that has a night-shift.jsonl,
 *                                           except dry-run* folders (hand-driven; one SKIP line each)
 *   node scripts/verify.ts runs/<name> ...  just these folders (dry runs included)
 *
 * Prints one line per check, `PASS|FAIL|SKIP  <run>  <check>  <evidence>`, and exits 1 if any check
 * fails. The logic lives in src/verify/ (imported by their .ts names for Node's type stripping).
 */
import { join } from 'node:path';
import { exitCode, formatResult, runChecks, selectRuns, type CheckResult } from '../src/verify/checks.ts';
import { discoverRuns, loadRun } from '../src/verify/runlog.ts';

const args = process.argv.slice(2);
const { check: dirs, skipped } = args.length > 0 ? { check: args, skipped: [] } : selectRuns(discoverRuns(join(import.meta.dirname, '..', 'runs')));
if (dirs.length === 0 && skipped.length === 0) {
  console.error('verify: no run folders with a night-shift.jsonl found');
  process.exit(1);
}

const results: CheckResult[] = [...skipped];
for (const result of skipped) console.log(formatResult(result));
for (const dir of dirs) {
  let checks: CheckResult[];
  try {
    checks = runChecks(loadRun(dir));
  } catch (error) {
    checks = [{ run: dir, check: 'folder', verdict: 'FAIL', evidence: error instanceof Error ? error.message : String(error) }];
  }
  for (const result of checks) console.log(formatResult(result));
  results.push(...checks);
}
process.exitCode = exitCode(results);
