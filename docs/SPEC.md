# Ship Night: build spec

This is the contract every build session works from. If code and this file disagree, fix one of them on purpose.

## What Ship Night is

An overnight release crew built on Omega. Each cycle it reads the pull requests merged into a target repository since the last release tag, decides the next semantic version from **evidence in the code** (a diff of the public API), has Tirion write the changelog section and the version bump on a release branch, opens a release PR, waits until the tests and the SonarQube quality gate pass on that PR (sending any new SonarQube issue back to Tirion as a repair task, at most three rounds), then merges, tags, drafts the GitHub release and appends to the morning brief.

Pitch: *release tools trust the label; Ship Night checks the code.* A PR titled `fix:` that removes an exported function is a major release, whatever its label says.

## Hard requirements

1. **One command, no flags.** `npm start` is the first run and every restart. The crew reads its state and decides. There is no `--resume` flag.
2. **Never repeat an external effect.** Killed at any moment (`kill -9`), the next `npm start` must not create a second branch commit, PR, tag or release, and must not redo a finished step. See "Ledger and idempotency".
3. **Every code change in the target repo is made by Tirion** (`tirion --prompt`), never by Ship Night's own code editing files. Ship Night only runs git plumbing (worktree, commit, push) around Tirion's edits.
4. **Nothing merges until SonarQube passes it.** The release PR merges only when the SonarQube quality gate for that pull request is `OK` and the tests pass.
5. **Append-only logs written as work happens**, never rendered at the end.
6. Node.js >= 22.18, TypeScript, ESM. Strict TypeScript. Keep the SonarQube quality gate green on this repo: no new bugs, vulnerabilities, code smells above minor, or duplicated blocks.

## Target repository

- Configured by env: `TARGET_REPO=Thirumurugan-12/ufo` (a fork of unjs/ufo, MIT, pnpm, vitest, single package, exports in `src/index.ts`).
- SonarQube Cloud project for the target: `SONAR_TARGET_PROJECT_KEY=Thirumurugan-12_ufo`, organization `thirumurugan-12`, automatic analysis on (main branch and PRs are analysed by SonarQube Cloud itself). Read results through the public Web API (`https://sonarcloud.io/api/...`); a `SONAR_TOKEN` is optional.
- Local clone lives in `<WORK_DIR>/target`, release work in a git worktree per version under `<WORK_DIR>/worktrees/vX.Y.Z`. `WORK_DIR` defaults to `~/.ship-night/work/<owner>_<name>` and must lie outside Ship Night's repository (and outside the git repository of `SHIP_NIGHT_HOME`), so the target's tools never find Ship Night's config files when they search upward; the crew refuses to start otherwise.

## Cycle and schedule

`npm start` runs a loop:

1. Acquire the single-writer lock (see below). If another live crew holds it, log and exit 0.
2. If an unfinished release exists in the ledger, resume it at its first step that is not `done`.
3. Otherwise run Scout. If there are no merged PRs since the last tag, log `scout nothing to release` and sleep.
4. Sleep `CYCLE_MINUTES` (default 60) between cycles, writing a heartbeat line to the log every 10 minutes so the log shows the process was alive. `MAX_CYCLES` (default unlimited) and `RUN_HOURS` (default unlimited) stop the loop cleanly.

## The four agents

Each agent is an Omega agent/step with one role, an input artifact, an output artifact, and only the side effects listed. Handoffs are files on disk under `runs/<run-id>/`, never shared memory.

| Agent | Input | Work | Output artifact | Side effects it owns |
|---|---|---|---|---|
| **Scout** | target repo, last tag | list PRs merged since the last tag (GitHub API, by date as a pre-filter), keeping only those whose merge commit is in `<baseTag>..origin/main` of the fetched clone (after a rewind GitHub still lists PRs merged into the old history; the plan says how many were dropped as not on main), leaving out the crew's own release PRs (head `release/vX.Y.Z`, or recorded as a `release_pr` effect; the plan says how many); for each PR diff the public API (exports of `src/index.ts`, resolved through re-exports, with their type signatures, using the TypeScript compiler API) at the PR's base and merge commits; classify each PR as `breaking`, `feature`, `fix` or `chore` from the **API evidence first and the title prefix second**; record every disagreement between label and evidence; compute next semver | `plan.json` | none |
| **Drafter** | `plan.json` | create worktree + branch `release/vX.Y.Z` from main; run Tirion with a scoped prompt to (a) prepend the `CHANGELOG.md` section in the existing changelogen style, (b) set `package.json` version; verify the diff only touches those files; commit; push | `draft.json` (branch, commit sha) | local commit, branch push |
| **Prover** | `draft.json`, release PR number | wait for SonarQube's analysis of the PR, read its quality gate and new issues; run the target's tests in the worktree; if the gate fails, send the new issues to Tirion as one scoped repair prompt, commit, push, wait again; at most 3 rounds, then refuse. An analysis that never comes (`SONAR_ANALYSIS_TIMEOUT_MINUTES`, default 10) is transient, not a refusal: the step fails and the release stays active; the resumed attempt, if the head is still unanalysed, pushes one empty commit `chore(release): re-trigger SonarQube analysis for vX.Y.Z` (effect `sonar_nudge`) and waits for that commit's analysis | `proof.json` (gate status, issues before/after, test result, rounds) | Tirion edits inside the worktree, repair commits pushed to the release branch |
| **Shipper** | `plan.json`, `draft.json`, `proof.json` | open the release PR (before Prover, so SonarQube analyses it); after a passing proof: merge the PR, create tag `vX.Y.Z` on the merge commit, create a **draft** GitHub release with the notes; on a refused proof: leave the PR open, label it `ship-night:refused`, explain why; write the morning brief | PR URL, tag, draft release, `reports/morning.md` | PR create, PR merge, tag create, release create |

Step order within one release (the "N of 8" numbers in the log):
1 scout.plan → 2 drafter.branch → 3 drafter.changelog (Tirion) → 4 drafter.push → 5 shipper.open_pr → 6 prover.verify (incl. repair rounds) → 7 shipper.merge_tag_release → 8 shipper.brief

## Ledger and idempotency

State lives in SQLite at `state/ledger.db` (use Node's built-in `node:sqlite` `DatabaseSync`; no native modules). WAL mode, every write in a transaction.

```sql
create table if not exists releases (
  release_id text primary key,  -- repo@vX.Y.Z
  repo text, version text, base_tag text, status text,  -- active | shipped | refused
  basis_sha text, basis_prs text,  -- main's head and merged PR numbers (JSON) the plan was based on; null = unknown
  reopened_at text,                -- set when a refused release is re-opened
  created_at text, updated_at text
);
create table if not exists steps (
  idem_key text primary key,    -- sha256(repo|version|step)
  release_id text, step text, step_no int,
  status text,                  -- pending | running | done | failed | refused
  attempt int, started_at text, finished_at text, detail text  -- detail is JSON
);
create table if not exists effects (
  effect_key text primary key,  -- sha256(repo|version|effect_type)
  effect_type text, external_id text, created_at text
);
```

**Before every external write, two checks:** the local `effects` table (fast path), then the remote itself (the real check). If the remote already has it, record it in `effects` and reuse it.

| Effect | Remote check | On restart |
|---|---|---|
| push release branch | branch exists on remote? same tip as ledger? | reuse; never force-push over a completed bump |
| version bump + changelog | worktree `package.json` version already equals target and CHANGELOG has the section? | skip Tirion, keep the commit |
| open release PR | an open or merged PR with head `release/vX.Y.Z` (one closed without merging was thrown away by a human and does not count) | reuse its number; never open a second. If the ledger's PR has since been closed unmerged, warn, open a fresh PR and point the ledger row at it |
| merge PR | PR already merged? | skip |
| create tag | tag exists? points at the merge commit? | skip if same; if different, refuse and report |
| create draft release | release for tag exists (including drafts)? | reuse |
| SonarQube re-trigger (empty commit) | a commit with that subject is on the release branch? (pushed if the remote is behind) | reuse; at most one per release attempt (a re-opened release may nudge once more) |

A step is marked `running` (with attempt+1) before it starts and `done` only after its effect is recorded. On restart, a `running` step is re-entered and relies on the remote checks above.

**Refused releases and new merges.** Scout records each release's basis (main's head sha and the merged PR numbers in the plan). When Scout plans a version that is already `refused`: if main has not moved since that basis, the crew logs `vX.Y.Z is already refused; waiting for new merges` and stops; if it has moved (or the basis is unknown, as on rows written before it was recorded), the release is re-opened: its checkpoint is dropped, it becomes `active` on the new basis, all eight steps go back to `pending`, and the log says `re-opening vX.Y.Z: refused at <sha7>, main is now <sha7> (+N merged PRs)`. Effects rows are kept, so the open release PR is reused; the branch is rebuilt from main in a fresh worktree, Tirion rewrites the changelog for the new PR set, and the crew force-updates its own release branch to the new commit. A `shipped` release is never re-opened. When new merges change the version instead, the old release stays `refused` and the new one supersedes it: the old release PR is closed with a comment naming the new version (effect `superseded_notice`).

**Single-writer lock:** `runs/.lock` (JSON: pid, host, started_at, heartbeat_at), created with an exclusive open (`wx`). Heartbeat every 15 s. A lock whose heartbeat is older than 60 s, or whose pid is not alive on this host, is stale and is taken over (log the takeover). Release the lock on clean exit and on SIGINT/SIGTERM.

## Logs

- `runs/night-shift.log`: one line per event, `YYYY-MM-DD HH:MM:SS  agent  step  message`. Restarts print `system  process started` and `system  resumed vX.Y.Z at step N of 8 (step name)`.
- `runs/night-shift.jsonl`: one JSON object per event `{ts, run_id, release_id, agent, step, step_no, status, duration_ms, detail}`.
- Both are opened in append mode and fsync'd after each line.

## Tirion wrapper

`src/tirion/run.ts` spawns `tirion --prompt <text> -C <worktree> --mode build --format result-json --prompt-permission-mode allow-and-record --timeout <s>`; captures the result JSON (session id, cost, tokens, final message) into the step detail and the jsonl log. Prompts are scoped: they name the exact files Tirion may change. After Tirion returns, Ship Night verifies with `git diff --name-only` that only allowed files changed; anything else is reverted and the step fails.

## Morning brief

`reports/morning.md`, rewritten by Shipper after each release from the ledger and jsonl (never hand-edited). Sections:

- **Shipping**: version(s), headline changes, PR and release links.
- **Risky**: what the crew is least sure about and why, especially every PR whose label disagreed with the API evidence.
- **Refused**: what it would not ship and why.
- **Numbers**: SonarQube issues before/after, gate result, tests, Tirion rounds, time taken, restarts survived.
- **Needs you**: the approvals (publish the draft release).

Tone: clear, short, honest, a little dry humour is fine.

## Feeder (outside the crew)

`scripts/feeder.ts`, run with `npm run feeder`. Simulates a team merging work overnight on the fork by replaying the real upstream history: it starts the fork's `main` at an older upstream tag (one-time `npm run feeder -- --reset v1.5.4`) and, each time it runs, takes the next N upstream commits, opens a PR for each on the fork with the original commit title, and merges it. Each `--reset` makes a reset id (stored in `state/feeder.json`) that is part of every branch name (`feeder/<resetId>/<sha10>`, `feeder/<resetId>/plant-tidy-query`), so a replay never reuses PRs of a history it rewound; a merged PR found for a branch counts only if its merge commit is on the fork's main. It also supports planting a scripted PR (`--plant`) titled `fix: tidy query helpers` that removes or renames an export, to demonstrate label-vs-evidence detection. The README must say plainly that the feeder exists and what it does.

## Repo layout

```
src/index.ts                       entry for npm start (loop)
src/crew.ts                        Omega wiring: agents, handoffs, resume
src/agents/{scout,drafter,prover,shipper}.ts
src/api-diff/{extract,compare}.ts  public API extraction and comparison
src/semver.ts
src/ledger/{store,effects,lock}.ts
src/github/{client,prs,tags,releases}.ts
src/sonar/client.ts
src/tirion/{run,repair}.ts
src/log/{logger,render}.ts
src/brief/morning.ts
scripts/feeder.ts
scripts/pull-the-plug.sh           kills the crew at a random step and restarts it
tests/**/*.test.ts                 vitest; idempotency tests for every effect row above
```

## Testing

vitest with coverage (lcov at `coverage/lcov.info`). Unit tests must cover: semver computation, API diff classification (removed export, renamed export, changed signature, added export), label-vs-evidence disagreement, lock acquisition/staleness/takeover, ledger step transitions, and for every effect in the table a test that simulates a crash after the remote write but before the ledger write and proves the next run does not repeat it (GitHub client mocked behind an interface).
