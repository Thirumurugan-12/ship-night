# Ship Night

An overnight release crew built on Omega. It reads the PRs merged since the last tag, checks the public API instead of trusting PR labels, has Tirion write the changelog and the version bump, waits for SonarQube to pass the release PR, and leaves one release PR, one draft release and an honest morning brief.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with Tirion, Omega and SonarQube Cloud.

## The problem

Release tools trust the label. If a PR that removes a public function is tagged `fix:`, semantic-release, release-please and changesets all ship it as a patch, and every user on `^1.4` breaks the next morning.

Ship Night checks the code instead of the label. It diffs the public API for every merged PR, forces a major version when the evidence says so, has Tirion write the changelog and the bump, refuses to merge the release PR until SonarQube passes it, and survives being killed at any step without creating a second PR, tag or release.

## Architecture

```mermaid
flowchart LR
  subgraph Omega["Omega workflow ship-night-release (checkpoint per superstep)"]
    direction LR
    S["1 Scout<br/>scout.plan<br/>API diff → semver"] --> D["2-4 Drafter<br/>branch · changelog · push"]
    D --> O["5 Shipper<br/>open_pr (draft)"]
    O --> P["6 Prover<br/>verify"]
    P --> M["7 Shipper<br/>merge · tag · draft release"]
    M --> B["8 Shipper<br/>brief"]
  end
  D -- "scoped prompt:<br/>CHANGELOG.md, package.json" --> T(["Tirion<br/>(Omega supervised CLI subagent)"])
  P <-- "new issues → repair prompt<br/>(max 3 rounds)" --> T
  P -- "quality gate + new issues<br/>for the PR" --> Q[("SonarQube Cloud")]
  Omega -. "beginStep / completeStep<br/>effects (local check)" .-> L[("Ledger<br/>state/ledger.db")]
  Omega -. "checkpoints" .-> C[("state/checkpoints/")]
  M -- "remote checks before every write" --> G[("GitHub")]
  B --> R["reports/morning.md"]
```

Each box is a `toolStep` of one Omega workflow (`src/crew.ts`), backed by a registered Omega tool that calls the agent function, records the step in the ledger and logs it as `N of 8`. Steps that touch the network carry an Omega retry policy (3 attempts, 5 s backoff); refusals are never retried.

## Pull the plug

Kill it at any moment and start it again. That is the whole recovery procedure:

```bash
kill -9 <pid of the crew>   # or Ctrl-C, or pull the power cord
npm start                   # same command as the first run; there is no --resume flag
```

Or let the script do it at a random moment and count the results on GitHub:

```bash
scripts/pull-the-plug.sh        # kill -9 after a random 20-120 s
scripts/pull-the-plug.sh 45     # ... after 45 s
```

What you will see in `runs/night-shift.log` after the restart:

```
2026-12-20 02:14:07  system  took over a stale lock from pid 48121 on night-box (last heartbeat 2026-12-20T02:13:41.512Z)
2026-12-20 02:14:07  system  process started
2026-12-20 02:14:07  system  resumed v2.0.0 at step 5 of 8 (shipper.open_pr)
2026-12-20 02:14:08  shipper  shipper.open_pr  5 of 8 started (attempt 2)
2026-12-20 02:14:09  shipper  shipper.open_pr  5 of 8 done: release PR #31 https://github.com/…/pull/31
```

Finished steps are not run again: the Omega workflow resumes from its last checkpoint, so Scout, Drafter and Tirion are not called. The step that was cut off is re-entered, and every external write in it is checked against the remote first:

| Effect | Remote check before writing | On restart |
|---|---|---|
| push release branch | branch exists on the remote at the same commit? | reuse; never force-push |
| version bump + changelog | worktree `package.json` already at the version and `CHANGELOG.md` has the section? | skip Tirion, keep the commit |
| open release PR | any PR (any state) with head `release/vX.Y.Z`? | reuse its number; never open a second |
| merge PR | PR already merged? | skip |
| create tag | tag exists? on the merge commit? | skip if same; refuse and report if not |
| create draft release | release for the tag exists (drafts included)? | reuse |

`scripts/pull-the-plug.sh` ends by asking GitHub (via `gh`) how many release PRs, tags and releases exist for the version, and fails unless it is exactly one of each.

### Pull the plug yourself

A timed kill rarely lands in the most dangerous moment: GitHub has already merged the PR (or created the tag, or the release) and the ledger does not know yet. Fault injection puts the kill exactly there:

```bash
npm run feeder                               # give the crew something to release
scripts/pull-the-plug.sh --after merge       # or: release_pr, tag, draft_release, branch_push
```

The script runs `npm start` with `SHIP_NIGHT_FAULT_INJECTION=1 SHIP_NIGHT_CRASH_AFTER=merge`. Right after the merge succeeds, the crew logs `fault injection: SIGKILL after remote merge, before the ledger write` and sends itself `SIGKILL`: no cleanup, the lock is left behind. The script then starts the crew again without injection (it takes over the stale lock, finds the merged PR on GitHub and records it instead of merging again), checks GitHub for exactly one release PR, tag and release, and prints `PASS` or `FAIL`.

By hand:

```bash
SHIP_NIGHT_FAULT_INJECTION=1 SHIP_NIGHT_CRASH_AFTER=tag MAX_CYCLES=1 npm start   # dies after the tag
MAX_CYCLES=1 npm start                                                             # resumes
```

`SHIP_NIGHT_CRASH_AFTER` takes a comma-separated list of effect types and is ignored unless `SHIP_NIGHT_FAULT_INJECTION=1` is also set; when active, the crew says so at startup. Each crash fires once per release: `state/crash-fired.json` records it before the kill, so a restart with the same variables resumes instead of dying again. Delete that file to re-arm.

## How to run

```bash
npm install
cp .env.example .env      # set TARGET_REPO, and GITHUB_TOKEN unless `gh auth login` is done
gh auth setup-git         # so git can push release branches to the target
npm start
```

`npm start` builds, then loops: acquire the lock, resume the active release or run Scout, sleep `CYCLE_MINUTES` (heartbeat every 10 minutes), repeat. `MAX_CYCLES` and `RUN_HOURS` stop it cleanly; SIGINT/SIGTERM release the lock and exit. A cycle that fails is logged with its step and resumed on the next cycle. If another live crew holds `runs/.lock`, the new one logs that and exits 0.

Outputs: `runs/night-shift.log` and `runs/night-shift.jsonl` (append-only, fsync'd per line), handoff artifacts in `runs/<run-id>/` (`plan.json`, `draft.json`, `pr.json`, `proof.json`, `ship.json`), `reports/morning.md`.

The target clone and the release worktrees live **outside this repository**, in `WORK_DIR` (default `~/.ship-night/work/<owner>_<name>/`, with `target/`, `worktrees/vX.Y.Z/` and the feeder's `feeder/`). A worktree inside Ship Night's checkout let the target's tools search upward and find Ship Night's own config: vitest picked up `ship-night/vitest.config.ts`, found no tests and Prover refused a good release. `npm start` and the feeder refuse to start when `WORK_DIR` lies inside this repository or inside the git repository that holds `SHIP_NIGHT_HOME`. A `work/` directory left by an older version can be deleted.

No network call can hang a night: every git command has a wall-clock limit (network commands `GIT_NETWORK_TIMEOUT_SECONDS`, default 120 s, local ones 60 s) and is SIGKILLed at it; git never prompts for credentials (`GIT_TERMINAL_PROMPT=0`) and network commands abort a stalled transfer after 30 s below 1 kB/s. A fetch, ls-remote, push or clone that times out or fails transiently is tried up to 3 times with backoff (a push sends a fixed sha to a fixed ref, so a retry is a no-op if the first one landed). GitHub and SonarQube requests time out after 60 s; reads are retried up to 3 times on network errors, 5xx and rate limits (honouring `retry-after`). Writes are never retried blindly: a create that timed out triggers one more remote check, and if nothing landed the step fails, is logged with the reason, and the next cycle resumes it from the ledger. Tirion is killed by its sandbox a minute after its own `--timeout`, and the wrapper gives up 30 s after that if the kill did not end it.

## The ledger

`state/ledger.db` is SQLite through Node's built-in `node:sqlite` (WAL, one transaction per write), with three tables:

- `releases`: one row per `repo@vX.Y.Z`, `active` → `shipped` or `refused`.
- `steps`: one row per release step, keyed by `sha256(repo|version|step)`. A step is `running` (attempt + 1) before it starts and `done` only after its output is recorded in `detail` (the Plan, Draft, PR, Proof and outcome the morning brief reads). A step left `running` by a kill is re-entered.
- `effects`: one row per external write, keyed by `sha256(repo|version|effect)`. Before every write: the local table (fast path), then the remote (the real check). A remote that already has it is recorded and reused.

Omega's checkpoints are the second half: every `workflow.checkpointed` event is written to `state/checkpoints/<release>.json` (temp file + rename) and appended to `state/checkpoints.jsonl` before the next superstep starts. On start, an active release with a checkpoint is resumed with `runner.resume(workflow, { input }, { checkpoint })`; without one, the workflow runs again and the ledger skips every step that is `done`. A single-writer lock (`runs/.lock`, exclusive create, 15 s heartbeat, stale after 60 s or a dead pid) keeps two crews from writing at once.

## Tirion and SonarQube

Ship Night aims for the top of the ladder:

- **Good**: SonarQube analyses the release PR.
- **Better**: the crew reads the quality gate and the new issues for that PR through the SonarQube Web API, and refuses to merge on a failing gate.
- **Best**: Omega agents read SonarQube's results and hand every code change to Tirion. Nothing merges until SonarQube passes it.

Every code change in the target repository is made by Tirion. Ship Night only runs git plumbing around it (worktree, commit, push):

- Drafter sends Tirion one scoped prompt: write the `CHANGELOG.md` section in the existing changelogen style and set the `package.json` version, nothing else.
- Prover waits for SonarQube's analysis of the release PR, reads the gate and new issues, runs the target's tests, and when the gate fails sends the new issues to Tirion as one repair prompt naming exactly the flagged files (`src/tirion/repair.ts`). At most three rounds, then it refuses: the PR stays open, labelled `ship-night:refused`, with a comment explaining why.

Tirion runs as an Omega supervised CLI subagent (`src/tirion/run.ts`): `createShellSubagentProfile` + `CommandSubagentRunner` under a `SubagentSupervisor` whose sessions are recorded in `state/subagents.json` (`FileSubagentSessionStore`, encrypted with a key in `OMEGA_HOME`). The command is `tirion --prompt - -C <worktree> --mode build --format result-json --prompt-permission-mode allow-and-record --timeout <s>` with the prompt on stdin, inside a `LocalSandbox` that starts from an empty environment plus `PATH`, `HOME` and the variables Tirion needs to find its config. Session id, final message, cost and tokens from the result JSON go into the step detail and the jsonl log. Afterwards git, not Tirion, says what changed: anything outside the allowed files is reverted and the step is refused.

## The feeder (disclosure)

The fork does not get real overnight merges, so **`scripts/feeder.ts` simulates a team by replaying real upstream history**. It is not part of the crew and never runs from `npm start`.

```bash
npm run feeder -- --reset v1.5.4   # one-time: force the FORK's main back to upstream v1.5.4,
                                   # and delete the fork's newer version tags
npm run feeder                     # replay the next 6 upstream (unjs/ufo) commits:
                                   # one PR per commit with the original title and body, merged
npm run feeder -- --count 3        # ... or the next 3
npm run feeder -- --releasable 2   # replay until 2 releasable commits (feat, fix, perf, refactor,
                                   # or any `!` breaking marker) are in, plus the chores before
                                   # them; capped by --count when both are given
npm run feeder -- --releasable 1 --every 30
                                   # overnight loop: repeat that every 30 minutes until upstream
                                   # is exhausted; Ctrl-C / SIGTERM stops between batches
npm run feeder -- --plant          # open and merge "fix: tidy query helpers", which renames
                                   # an exported function in src/ (no breaking label)
```

It refuses to touch any repository that is not a fork owned by the authenticated user. Progress is kept in `state/feeder.json`, and replayed PRs say in their body which upstream commit they came from. Upstream's own release commits (`chore(release): ...`) are never replayed, because the crew cuts its own releases and upstream's CHANGELOG and version bump would clash with them. They are recorded in the state as skipped and do not count towards `--count`. Every line the feeder prints is also appended, with an ISO timestamp, to `runs/feeder.log`. In `--every` mode a batch that fails (say, a GitHub hiccup) is logged and retried at the next interval. The planted PR is the label-versus-evidence demo: Scout sees the removed export and releases a major version whatever the title says.

## Setup

- Node.js >= 22.18 (for `node:sqlite` and running `scripts/feeder.ts` directly), `git`, `gh`, `tirion` on `PATH` with a configured model.
- A fork of `unjs/ufo` as the target, analysed by SonarQube Cloud with automatic analysis on (main and PRs).
- `.env` from `.env.example`; every variable is documented there. `TARGET_REPO` is the only one without a usable default.

## Tests

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

vitest with coverage (`coverage/lcov.info`). The suite covers semver, API diff classification, label-vs-evidence disagreements, the lock, ledger transitions, a simulated crash after every remote write in the effects table, the Omega wiring (resume from a saved checkpoint does not re-run finished steps; a kill between the release PR's remote write and its ledger write opens no second PR), the Tirion subagent wrapper (driving a stand-in `tirion` executable through Omega's supervisor), and the main loop.
