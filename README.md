# Ship Night

An overnight release crew built on Omega. It reads the PRs merged since the last tag, checks the public API instead of trusting PR labels, has Tirion write the changelog and the version bump, waits for SonarQube to pass the release PR, and leaves one release PR, one draft release and an honest morning brief.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with Tirion, Omega and SonarQube Cloud.

**Demo video (2 min):** https://youtu.be/xl85GnjTTvU · **SonarQube Cloud:** [Thirumurugan-12_ship-night](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) · **6-hour run log:** [`runs/6h-run-2026-12-21/`](runs/6h-run-2026-12-21/)

## The problem

Release tools trust the label. If a PR that removes a public function is tagged `fix:`, semantic-release, release-please and changesets all ship it as a patch, and every user on `^1.4` breaks the next morning.

Ship Night checks the code instead of the label. It diffs the public API for every merged PR, forces a major version when the evidence says so, has Tirion write the changelog and the bump, refuses to merge the release PR until SonarQube passes it, and survives being killed at any step without creating a second PR, tag or release.

## Results (dry run, 20 Dec 2026)

This was a dry run, driven by hand one cycle at a time (`MAX_CYCLES=1`). It ran against the fork [Thirumurugan-12/ufo](https://github.com/Thirumurugan-12/ufo) with real GitHub, real SonarQube Cloud and real Tirion. It was **not** the 6-hour unattended run (see below).

| Release | From | Why (Scout's evidence) | PR label said | Release PR |
|---|---|---|---|---|
| v1.6.0 | v1.5.4 | feature: new export `filterQuery` (#27); 27 replayed PRs, 2 of them fixes | feat | #28 |
| v2.0.0 | v1.6.0 | breaking: PR #30 "fix: tidy query helpers" renamed export `encodeQueryItem` → `encodeQueryEntry` (planted by the feeder) | fix (patch): overruled | #31 |
| v2.1.0 | v2.0.0 | feature: PR #39 "fix: fix `parsePath` return type" added the export `ParsedPath`; the TypeScript checker judged the narrower `parsePath` return type compatible | fix: overruled | #40 |
| v2.1.1 | v2.1.0 | fix (#42) | fix | #43 |
| v2.1.2 | v2.1.1 | fix (#49); the crew's own previous release PR #43 was left out of the notes | fix | #50 |

Every release passed the SonarQube PR quality gate and ufo's test suite with 0 repair rounds. Each was merged, tagged and given a draft release, and none was published. The morning brief on v2.0.0: *"labelled fix, but the code removes `encodeQueryItem`, adds `encodeQueryEntry`: breaking. Released as breaking, whatever the label says."* Upstream ufo shipped the #39 change as a patch (1.6.2). Ship Night counts a new export as a minor.

A clean release cycle (plan → changelog by Tirion → push → PR → SonarQube + tests → merge, tag, draft release) took about 1.5 minutes (v2.0.0: 86 s; v1.6.0 re-run: ~80 s). Prover's verify step took 35-46 s. A batch of 6 `chore(deps)` PRs gave "nothing to release", and no PR was opened.

Evidence you can check:

- [`runs/dry-run-2026-12-20/night-shift.log`](runs/dry-run-2026-12-20/night-shift.log): the human-readable log.
- [`runs/dry-run-2026-12-20/night-shift.jsonl`](runs/dry-run-2026-12-20/night-shift.jsonl): the same run as structured events.
- [`runs/dry-run-2026-12-20/morning-brief.md`](runs/dry-run-2026-12-20/morning-brief.md): the brief the crew wrote.
- The fork's [pull requests](https://github.com/Thirumurugan-12/ufo/pulls?q=is%3Apr), [tags](https://github.com/Thirumurugan-12/ufo/tags) and [releases](https://github.com/Thirumurugan-12/ufo/releases). Draft releases are only visible to people with push access to the fork.

## The 6-hour unattended run

The crew ran unattended under a supervisor from 2026-12-21 09:29:04Z (14:59 IST) to 15:55:30Z (21:25 IST), 6 h 26 min, against the fork [Thirumurugan-12/ufo](https://github.com/Thirumurugan-12/ufo), with real GitHub, SonarQube Cloud and Tirion; the feeder merged the next replayed upstream change every hour.

| Release | Why (Scout's evidence) | PR label said | Release PR |
|---|---|---|---|
| v1.5.5 | fix from #75 "fix(parseQuery): use object with null prototype" | fix | #76 |
| v1.5.6 | fix from #77 "fix(parseFilename): use optional chaining" | fix | #78 |
| v1.6.0 | feature from #79 "feat: add filterQuery utility" | feat | #80 |
| v2.0.0 | breaking from #81 "fix: tidy query helpers" (planted by the feeder; removes `encodeQueryItem`, adds `encodeQueryEntry`) | fix: overruled by API evidence | #83 |
| v2.1.0 | feature from #91 "fix: fix parsePath return type" (adds an export) | fix: overruled | #92 |
| v2.1.1 | fix from #94 "fix(withBase, withoutBase): prevent false prefix matches" | fix | #95 |

Measured: 7 cycles (6 releases, 1 "nothing to release"). GitHub holds exactly 6 release PRs and 6 draft releases from this run, no duplicates. 6 Tirion changelog runs, average 22.5 s, $1.28 in total by Tirion's estimate. 36 heartbeats.

The scheduled pull-the-plug: at 12:54:05Z the supervisor sent `kill -9` (exit 137). It restarted the crew at 12:54:20Z (15 s later), which took over the stale lock and went on releasing.

Logs: [`runs/6h-run-2026-12-21/`](runs/6h-run-2026-12-21/). A raw terminal recording of the live Tirion session that wrote this section: [`docs/recordings/2026-12-22-tirion-readme-6h-run.cast`](docs/recordings/2026-12-22-tirion-readme-6h-run.cast) (asciicast v2).

What went wrong:

- The kill landed between cycles, while the crew was idle, not mid-release. Kills mid-release (after merge, after tag) were tested in the dry run above.
- The last cycle took 55 min (15:00Z to 15:55Z) instead of about 1.5 min: two GitHub calls timed out after 60 s (15:17Z, 15:40Z) and were retried; heartbeats, due every 10 min, had gaps of up to 17 min. The laptop was likely asleep or offline for part of that.
- PR #51, a bogus v2.0.0 release PR from an aborted start at 09:11Z on history that was later rewound, is still merged on the fork; its draft release was deleted by hand. Two bugs caused it (rows 10 and 11 below).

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

What `runs/night-shift.log` showed in the dry run after a SIGKILL right after the merge (v2.1.1):

```
2026-12-20 16:24:40  system  fault injection: SIGKILL after remote merge, before the ledger write
2026-12-20 16:24:43  system  took over a stale lock from pid 10370 on Thirumurugans-MacBook-Pro.local (last heartbeat 2026-12-20T16:24:29.591Z)
2026-12-20 16:24:43  system  process started
2026-12-20 16:24:43  system  resumed v2.1.1 at step 7 of 8 (shipper.merge_tag_release)
2026-12-20 16:24:43  shipper  shipper.merge_tag_release  7 of 8 started (attempt 2)
2026-12-20 16:24:48  shipper  shipper.merge_tag_release  7 of 8 done: merged, tagged v2.1.1, draft release …
```

Finished steps are not run again: the Omega workflow resumes from its last checkpoint, so Scout, Drafter and Tirion are not called. The step that was cut off is re-entered, and every external write in it is checked against the remote first:

| Effect | Remote check before writing | On restart |
|---|---|---|
| push release branch | branch exists on the remote at the same commit? | reuse; force-push only when a refused release is rebuilt on a newer main |
| version bump + changelog | worktree `package.json` already at the version and `CHANGELOG.md` has the section? | skip Tirion, keep the commit |
| open release PR | an open or merged PR with head `release/vX.Y.Z`? (a closed, unmerged one is ignored) | reuse its number; never open a second |
| merge PR | PR already merged? | skip |
| create tag | tag exists? on the merge commit? | skip if same; refuse and report if not |
| create draft release | release for the tag exists (drafts included)? | reuse |

`scripts/pull-the-plug.sh` ends by asking GitHub (via `gh`) how many release PRs, tags and releases exist for the version, and fails unless it is exactly one of each. A release PR counts the way the crew counts it: open, or merged with its merge commit still on the default branch; PRs closed without merging or merged into a rewritten history are listed as ignored. `scripts/pull-the-plug.sh --check` only re-runs this count for the ledger's latest release, without starting or killing anything.

### Measured in the dry run

| Kill | Where | Restart | GitHub afterwards (PR / tag / release) |
|---|---|---|---|
| `kill -9` | v2.1.0, during Tirion's changelog (step 3) | took over the stale lock, resumed at step 3 | 1 / 1 / 1 |
| `kill -9` | v2.1.0, during Prover (step 6) | took over the stale lock, resumed at step 6 | 1 / 1 / 1 |
| `kill -9` | v2.1.0, 2 s into merge/tag/release (step 7) | took over the stale lock, resumed at step 7 | 1 / 1 / 1 |
| SIGKILL (fault injection) | v2.1.1, after GitHub confirmed the merge, before the ledger write | adopted the merge: PASS | 1 / 1 / 1 |
| SIGKILL (fault injection) | v2.1.2, right after the tag was created | PASS | 1 / 1 / 1 |
| unplanned | laptop slept mid-run; a git call hung 2 h 44 min | `kill -9` + restart resumed at step 6 and reused release PR #28 | 1 PR |

Across the dry run: 18 process starts, 6 stale-lock takeovers after `kill -9` / SIGKILL, 0 duplicated PRs, tags or releases. The hang is bug 4 below.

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

## Found in a real run, fixed by Tirion

The dry run and the start of the 6-hour run found eleven bugs. Each fix was written by a Tirion session named in its commit message.

| # | Symptom | Fix | Commit (session) |
|---|---|---|---|
| 1 | A unique-symbol property key printed with a per-program id (`__@protocolRelative@155`), so six `chore(deps)` PRs looked like an API change and were planned as 2.0.0 | fixed | `7ffbd09` (sess_91b0b2972f6f3c0c) |
| 2 | Making a parameter optional (`parseFilename`) was called breaking by string comparison | compatibility decided by the TypeScript checker on both checkouts in one program | `ded5b2c` (sess_213e11ec86d98a2c) |
| 3 | A closed, unmerged release PR (#7) was adopted again by branch name | fixed | `9141c31` (sess_213e11ec86d98a2c) |
| 4 | A `git ls-remote` hung 2 h 44 min on a dead connection after the laptop slept | every network call has a timeout and retries | `b60cbd7` (sess_60608a81e1d59f20) |
| 5 | Release worktrees inside the repo made vitest load Ship Night's own config ("No test files found"), so Prover refused v1.6.0 | worktrees live outside the repo | `b60cbd7` (sess_60608a81e1d59f20) |
| 6 | A refused release was never retried, even after new merges | re-opened when main moves | `dd42f11` (sess_7793fc0804d8205b) |
| 7 | SonarQube Cloud registered release PR #40 but never analysed it | a missed analysis is transient; the crew pushes one empty commit to re-trigger it (analysed within ~40 s) | `cac7e0e` (sess_03fab6a6bc8a9016) |
| 8 | The crew's own release PR #28 appeared in the next changelog | crew release PRs are excluded | `cac7e0e` (sess_03fab6a6bc8a9016) |
| 9 | SonarQube turned the gate red (S7727, S1529) after bug 2's fix | issues fixed | `95a8696` (sess_86d4ad7c2e861a8f) |
| 10 | After the fork was rewound, merged release PRs from rewritten history could be adopted again | merged PRs whose merge commit is not on main are ignored | `906a2da` (sess_f8fb9c7bcd956bfa) |
| 11 | After the rewind the feeder reused old branch names, so nothing new merged, and Scout counted 49 old PRs and planned a bogus v2.0.0 (PR #51) | Scout counts only PRs whose merge commit is in baseTag..main; feeder branches are namespaced per reset | `64661df` (sess_494195076b99968d) |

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

### Measured

Inside the crew (dry run):

- Tirion wrote 8 changelog + version bumps: 31 s and $0.17 each on average, $1.37 in total (Tirion's own cost estimate). It only ever touched `CHANGELOG.md` and `package.json`.
- No release needed a SonarQube repair round.

Building Ship Night itself:

| | |
|---|---|
| Tirion runs that wrote the code | 14 (13 sessions, one resumed): stages 1-3 and every fix; commits name the session |
| Tirion usage for building | 33.0 M input tokens, 0.53 M output tokens; $27.51 by Tirion's own estimate (run on a Claude plan via the `claude_code` provider) |
| SonarQube Cloud, project `Thirumurugan-12_ship-night`, main at `1e14a5a` | quality gate passed; 9,157 lines of code; 0 bugs, 0 vulnerabilities, 0 security hotspots, 0 code smells; 0.0% duplication; A ratings |
| Gate failures during the build | 3 (S2871 critical bug; then 12 issues; then S7727/S1529), each fixed by Tirion before the next feature |
| Tests | 303 (vitest), about 92% line coverage locally (coverage is not uploaded to SonarQube) |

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

## AI tools used besides Tirion

- **Claude Code** (Anthropic): wrote the Tirion prompts in `docs/`, reviewed Tirion's output, ran setup and the dry run and 6-hour run by hand (forking the target, SonarQube import, supervisor scripts outside this repo), and made small hand edits to this README, each marked in its commit message. Every source file of the crew was written by a Tirion session named in its commit.
- **Claude Opus 5.5** is also the model behind Tirion itself, through Tirion's `claude_code` provider.
- **Demo video:** built with HyperFrames; narration by the local Kokoro text-to-speech model; music from the HeyGen catalog; sound effects from Openverse (CC BY credits in the video description).

## Setup

- Node.js >= 22.18 (for `node:sqlite` and running `scripts/feeder.ts` directly), `git`, `gh`, `tirion` on `PATH` with a configured model.
- A fork of `unjs/ufo` as the target, analysed by SonarQube Cloud with automatic analysis on (main and PRs).
- `.env` from `.env.example`; every variable is documented there. `TARGET_REPO` is the only one without a usable default.

## Tests

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

vitest with coverage (`coverage/lcov.info`). The suite covers semver, API diff classification, label-vs-evidence disagreements, the lock, ledger transitions, a simulated crash after every remote write in the effects table, the Omega wiring (resume from a saved checkpoint does not re-run finished steps; a kill between the release PR's remote write and its ledger write opens no second PR), the Tirion subagent wrapper (driving a stand-in `tirion` executable through Omega's supervisor), and the main loop.
