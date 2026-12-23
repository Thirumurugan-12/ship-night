/**
 * The real-history backtest: `npm run backtest -- <dir> [<dir>...] [--pairs N] [--out reports/backtest.json]`.
 *
 * For each local clone, takes its newest N+1 `vX.Y.Z` tags and, for every consecutive pair, runs
 * Scout's API diff over the two real checkouts and compares its level with the bump the maintainers
 * shipped. Prints one line per pair and a summary per repo and in total, and saves the rows as JSON.
 * Never clones or fetches: clone the repositories beforehand. Exits 0 even when levels disagree
 * (disagreements are the finding), 1 only on a usage error.
 *
 * Runs with Node's type stripping; the same resolve hook as scripts/drill.ts maps the `.js`
 * specifiers inside ../src to their `.ts` sources.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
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

const { DEFAULT_PAIRS, backtestRepo } = await import('../src/backtest/repo.ts');
const { ZERO_MAJOR_NOTE, formatRow, formatSummary, summarize } = await import('../src/backtest/run.ts');

const USAGE = 'usage: node scripts/backtest.ts <dir> [<dir>...] [--pairs N] [--out reports/backtest.json]';

interface Args {
  dirs: string[];
  pairs: number;
  out: string;
}

function usageError(message: string): never {
  console.error(`backtest: ${message}\n${USAGE}`);
  process.exit(1);
}

function parsePairs(value: string | undefined): number {
  const pairs = Number(value);
  return Number.isInteger(pairs) && pairs > 0 ? pairs : usageError(`--pairs needs a positive integer, got "${value ?? ''}"`);
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { dirs: [], pairs: DEFAULT_PAIRS, out: join(import.meta.dirname, '..', 'reports', 'backtest.json') };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? '';
    if (arg === '--pairs') {
      args.pairs = parsePairs(argv[++index]);
    } else if (arg === '--out') {
      args.out = resolve(argv[++index] ?? usageError('--out needs a path'));
    } else if (arg.startsWith('--')) {
      usageError(`unknown option ${arg}`);
    } else {
      args.dirs.push(arg);
    }
  }
  return args.dirs.length > 0 ? args : usageError('no repository directories given');
}

const args = parseArgs(process.argv.slice(2));
for (const dir of args.dirs) {
  if (!existsSync(join(dir, '.git'))) {
    usageError(`${dir} is not a git clone`);
  }
}

console.log(ZERO_MAJOR_NOTE);
const repos = [];
for (const dir of args.dirs) {
  const rows = backtestRepo(dir, { pairs: args.pairs });
  for (const row of rows) console.log(formatRow(row));
  const summary = summarize(rows);
  console.log(formatSummary(dir, summary));
  repos.push({ dir: resolve(dir), summary, rows });
}
const allRows = repos.flatMap((repo) => repo.rows);
const total = summarize(allRows);
console.log(formatSummary('total', total));

mkdirSync(dirname(args.out), { recursive: true });
writeFileSync(args.out, `${JSON.stringify({ note: ZERO_MAJOR_NOTE, pairs: args.pairs, total, repos }, null, 2)}\n`);
console.log(`saved ${args.out}`);
process.exitCode = 0;
