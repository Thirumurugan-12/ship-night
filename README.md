# Ship Night

An overnight release crew built on Omega. It reads the PRs merged since the last tag, checks the public API instead of trusting PR labels, has Tirion write the changelog and the version bump, waits for SonarQube to pass the release PR, and leaves one release PR, one draft release and an honest morning brief.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with Tirion, Omega and SonarQube Cloud.

**Demo video (2 min):** https://youtu.be/MvXI1BlyOdE · **SonarQube Cloud:** [Thirumurugan-12_ship-night](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) · **6-hour run log:** [`runs/6h-run-2026-12-21/`](runs/6h-run-2026-12-21/) · **Run 2 (second library, mid-release kills):** [`runs/run2-pathe-2026-12-23/`](runs/run2-pathe-2026-12-23/) · **Backtest on real releases:** [`reports/backtest.json`](reports/backtest.json) · **Morning brief (HTML):** [preview](https://htmlpreview.github.io/?https://github.com/Thirumurugan-12/ship-night/blob/main/docs/morning-brief.html) · **For judges:** [JUDGES.md](JUDGES.md)

[![Screenshot of the morning brief dashboard for the 6-hour run (docs/morning-brief.html)](docs/images/morning-brief.png)](https://htmlpreview.github.io/?https://github.com/Thirumurugan-12/ship-night/blob/main/docs/morning-brief.html)

## Why the agents are deterministic

Scout's semver decision is deterministic on purpose: a hallucinated version is a broken release, and a published version cannot be taken back. Tirion is the only model in the loop, and it makes every code change: the changelog, the version bump, and the repairs when SonarQube or the tests say no. The Omega agents are the roles, the handoffs, the checkpoints and the retries. Each agent runs as Omega steps ([`src/crew.ts`](src/crew.ts)), and each step writes a file the next step reads:

- **Scout** ([`src/agents/scout.ts`](src/agents/scout.ts)) diffs the public API of the merged PRs and hands `plan.json` (next version, PRs, label-versus-code disagreements, reason) to Drafter.
- **Drafter** ([`src/agents/drafter.ts`](src/agents/drafter.ts)) has Tirion write the changelog and the bump, commits and pushes, and hands `draft.json` (branch, commit, Tirion session) to Shipper.
- **Prover** ([`src/agents/prover.ts`](src/agents/prover.ts)) reads the release PR from `pr.json`, waits for the SonarQube gate, runs the tests, sends failures to Tirion for repair, and hands `proof.json` (gate, issues, tests, verdict) to Shipper.
- **Shipper** ([`src/agents/shipper.ts`](src/agents/shipper.ts)) opens the release PR (`pr.json`), and only on a passing proof merges, tags and creates the draft release (`ship.json`), then writes the morning brief.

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

Measured: 7 cycles (6 releases, 1 "nothing to release"). GitHub holds exactly 6 release PRs and 6 draft releases from this run, no duplicates. 6 Tirion changelog runs, average 22.5 s, $1.28 in total by Tirion's estimate. 35 heartbeats (`npm run verify`).

The scheduled pull-the-plug: at 18:24 IST (12:54:05Z) the supervisor sent `kill -9` (exit 137, [`supervisor.log`](runs/6h-run-2026-12-21/supervisor.log)). The kill landed between releases: v2.0.0 had shipped at 12:34:16Z and the crew was waiting for its next cycle ([`night-shift.log` line 101](runs/6h-run-2026-12-21/night-shift.log)). The supervisor restarted the crew at 12:54:20Z (15 s later); it took over the stale lock and went on releasing. This proves restart and resume of the loop. It does not prove recovery mid-release. That proof is the fault-injection runs: [the 22 Dec run on the real fork](#fault-injection-on-the-real-fork-22-dec-2026) and the [dry run's crashes after merge and after tag](#measured-in-the-dry-run).

Logs: [`runs/6h-run-2026-12-21/`](runs/6h-run-2026-12-21/). A raw terminal recording of the live Tirion session that wrote this section: [`docs/recordings/2026-12-22-tirion-readme-6h-run.cast`](docs/recordings/2026-12-22-tirion-readme-6h-run.cast) (asciicast v2).

What went wrong:

- The kill landed between releases, while the crew waited for its next cycle, not mid-release. Kills mid-release were tested with fault injection: on the real fork on 22 Dec (after merge) and in the dry run (after merge, after tag). See [Pull the plug](#pull-the-plug). Run 2 shipped 8 releases in 1 h 47 min with both scheduled kills landing mid-release ([Run 2](#run-2-a-second-real-library-10-minute-cycles)); it is shorter than this run and does not replace it.
- The last cycle took 55 min (15:00Z to 15:55Z) instead of about 1.5 min: two GitHub calls timed out after 60 s (15:17Z, 15:40Z) and were retried; heartbeats, due every 10 min, had gaps of up to 17 min. The laptop was likely asleep or offline for part of that.
- PR #51, a bogus v2.0.0 release PR from an aborted start at 09:11Z on history that was later rewound, is still merged on the fork; its draft release was deleted by hand. Two bugs caused it (rows 10 and 11 below).

## Run 2: a second real library, 10-minute cycles

Run 2 is not the 6-hour log. It ran 1 h 47 min, shorter than run 1. Run 1 remains the 6-hour evidence. Files: [`runs/run2-pathe-2026-12-23/`](runs/run2-pathe-2026-12-23/).

The target was [Thirumurugan-12/pathe](https://github.com/Thirumurugan-12/pathe), a fork of unjs/pathe (path utilities), analysed by SonarQube Cloud as project `Thirumurugan-12_pathe`. The same replay feeder as run 1 ([disclosure](#the-feeder-disclosure)) reset the fork to upstream tag v1.1.2. It then replayed all 59 upstream commits since that tag, one releasable commit per 10-minute batch, until upstream ran out at 10:58:48Z ([`feeder.log`](runs/run2-pathe-2026-12-23/feeder.log), loop in [`feeder-loop.sh`](runs/run2-pathe-2026-12-23/feeder-loop.sh)). The crew ran with `CYCLE_MINUTES=10` and its own home (state, ledger, runs), separate from run 1, under [`supervise.sh`](runs/run2-pathe-2026-12-23/supervise.sh).

Span: 2026-12-23T09:25:46Z to 11:13:26Z, 1 h 47 min, 195 lines in [`night-shift.log`](runs/run2-pathe-2026-12-23/night-shift.log), 9 heartbeats (`npm run verify`).

| Release | From | Scout's plan | Release PR |
|---|---|---|---|
| v1.1.3 | v1.1.2 | fix from #10 | #13 |
| v2.0.0 | v1.1.3 | breaking from #15 (labelled feature, overruled by API evidence) | #17 |
| v3.0.0 | v2.0.0 | breaking from #18 (labelled breaking) | #19 |
| v4.0.0 | v3.0.0 | breaking from #21 (labelled breaking) | #22 |
| v4.1.0 | v4.0.0 | feature from #23 | #24 |
| v4.1.1 | v4.1.0 | fix from #27 | #28 |
| v4.1.2 | v4.1.1 | fix from #29 | #30 |
| v4.1.3 | v4.1.2 | fix from #34 | #35 |

8 releases shipped, 0 refused ([`morning-brief.md`](runs/run2-pathe-2026-12-23/morning-brief.md)). Each had SonarQube gate OK and tests passing before its merge. Tirion wrote 7 changelogs. The 8th, v3.0.0, found Tirion's bump already in the worktree after kill A, so there was no second Tirion call.

Two scheduled `kill -9`s, both aimed mid-release ([`supervisor.log`](runs/run2-pathe-2026-12-23/supervisor.log) lines 8 and 11). Run 1's kill landed between releases; these did not.

- **Kill A**, 09:57:34Z, while Tirion was writing v3.0.0's changelog (step 3 of 8). The supervisor restarted the crew 15 s later. It resumed at step 3, found the changelog and the bump already in the worktree, committed them without a second Tirion run, and shipped v3.0.0 ([`night-shift.log` lines 60-76](runs/run2-pathe-2026-12-23/night-shift.log)).
- **Kill B**, 10:09:19Z, five seconds into Prover's SonarQube gate wait for v4.0.0 (step 6 of 8). The supervisor restarted the crew 15 s later. It resumed at step 6 (attempt 2), the gate was OK, and it merged, tagged and shipped v4.0.0 ([`night-shift.log` lines 92-102](runs/run2-pathe-2026-12-23/night-shift.log)).

GitHub afterwards: exactly one merged release PR, one tag and one release per version, checked with `gh`. `npm run verify` passes every check for this folder (`no-duplicates`: 8 PRs, 8 tags, 8 releases).

Why there are three majors:

- **v2.0.0**: PR #15 "feat: add posix and win32 exports" was labelled feature, but Scout's API diff saw the default export change from a namespace (`export * as default`) to a plain object (`export default path`), which Scout treats as breaking. This is a judgement call on the cautious side. Upstream pathe shipped the same change inside its own 2.0.0.
- **v3.0.0**: PR #18 "feat!: set delimiter to ; in windows" is labelled breaking by the maintainers, a behaviour change the types cannot show. The crew ships the stronger of label and API evidence.
- **v4.0.0**: PR #21 "fix(join)!: preserve normalized unc paths" is labelled breaking by the maintainers.

Upstream batched these three changes into one 2.0.0. Replaying commit by commit as 10-minute releases splits each labelled break into its own major. A per-release semver tool does exactly that. It is not a bug.

The run was scheduled for 4 hours. The operator stopped it by hand at 11:13:25Z with SIGTERM (a clean stop, lock released), because upstream had nothing left to release ([`supervisor.log`](runs/run2-pathe-2026-12-23/supervisor.log) line 14). The last cycle, at 11:04:44Z, logged "nothing to release".

What went wrong in run 2:

- **Aborted attempt 1** (09:06 to 09:09Z, [`aborted-attempt-1/`](runs/run2-pathe-2026-12-23/aborted-attempt-1/)). Scout called every PR breaking, including "docs: fix typo", because of the namespace bug (row 14 below). It was stopped before any merge. Release PR #11, a wrong v2.0.0, was closed by hand with a comment and its branch deleted.
- **The stop command slipped.** While stopping attempt 1, the operator's first stop command matched the wrong process name and missed the supervisor. The supervisor restarted the crew once at 09:08:39Z ([`aborted-attempt-1/supervisor.log`](runs/run2-pathe-2026-12-23/aborted-attempt-1/supervisor.log)). It resumed at step 6 and was killed by pid before merging.
- **Wrong SonarQube key.** Run 2's `.env` was copied from run 1 and still had `SONAR_TARGET_PROJECT_KEY=Thirumurugan-12_ufo`. Prover waited for an analysis of ufo's PR #13 that would never match pathe's commit. The crew did the safe thing and did not merge without its gate. The operator killed it twice by hand (09:31:35Z and 09:35:38Z, written in [`supervisor.log`](runs/run2-pathe-2026-12-23/supervisor.log) as manual, not scheduled), fixed the key, and the crew resumed at step 6 and shipped v1.1.3. The verifier lists these two as non-scheduled kills.

The report in five formats: [`runs/run2-pathe-2026-12-23/report/`](runs/run2-pathe-2026-12-23/report/).

## Backtest: Scout on real release history

Does Scout's API evidence match what maintainers actually shipped? [`scripts/backtest.ts`](scripts/backtest.ts) (written by Tirion, sess_8af6a37b28e80163, commit `9c6f5ed`) answers that on real tags. Results: [`reports/backtest.json`](reports/backtest.json), data commit `0d2e152`.

Method: for each library, the newest 13 `vX.Y.Z` tags give 12 consecutive release pairs. Each pair is checked out locally and run through Scout's exact API-diff code, the same functions the crew uses. Scout's level is compared with the semver bump the maintainers shipped. Under 1.0, a 0.x minor counts as major. No labels are used, so this measures the API evidence alone.

6 libraries, 72 pairs: 50 agree (69%), 14 where Scout asks for a bigger bump than shipped, 8 where the maintainers shipped a bigger bump than the types show, 0 errors.

| Library | Pairs | Agree | Scout stricter | Maintainers bigger |
|---|---|---|---|---|
| unjs/ufo | 12 | 11 | 1 | 0 |
| unjs/pathe | 12 | 9 | 2 | 1 |
| unjs/destr | 12 | 10 | 0 | 2 |
| unjs/ohash | 12 | 11 | 1 | 0 |
| supermacro/neverthrow | 12 | 4 | 7 | 1 |
| gvergnaud/ts-pattern | 12 | 5 | 3 | 4 |
| **Total** | **72** | **50** | **14** | **8** |

Of the 14 "Scout stricter", 3 are real semver slips, checked by hand in the source:

- pathe v2.0.0 → v2.0.1 removed the exported type `Pathe` in a patch release. That breaks anyone who imports the type.
- ufo v1.6.1 → v1.6.2 added the exported type `ParsedPath` in a patch. Semver says minor. Run 1's v2.1.0 caught the same change in the replay.
- ohash v2.0.7 → v2.0.8 added the export `isEqual` in a patch. Semver says minor.

The other 11 are false alarms, where Scout is too cautious:

- neverthrow, 7 pairs: the classes `Ok`, `Err`, `ResultAsync` and heavily generic functions are compared by text.
- ts-pattern, 3 pairs: the very large generic types `P` and `Pattern`.
- pathe v2.0.1 → v2.0.2, 1 pair: the namespace text changed with internal edits.

A false alarm costs a needless major version. It never breaks a user.

The 8 "maintainers bigger" are behaviour, runtime or packaging changes that no type check can see: pathe v0.3.9 → v1.0.0; destr v1.0.1 → v1.1.0 and v1.2.2 → v2.0.0; neverthrow v6.2.2 → v7.0.0; ts-pattern v5.3.1 → v5.4.0, v5.4.0 → v5.5.0, v5.6.2 → v5.7.0 and v5.7.1 → v5.8.0. In the crew, the final level is the stronger of the PR label and the API evidence, so a `feat!:` or `BREAKING CHANGE` label still forces the major. The backtest shows why the label still matters.

Limits: unjs/scule was tried and dropped, because extracting its template-literal types ran the TypeScript printer out of memory. unjs/defu and remeda were skipped, because they have no `src/index.ts` entry at the root.

Reproduce: clone the six repositories with full tags, then run `npm run backtest -- <dir> [<dir>...] --pairs 12`. The script never clones or fetches.

## Check it yourself

No keys, no network.

**`npm run verify`** ([`scripts/verify.ts`](scripts/verify.ts)) re-reads the published run logs and checks the claims this README makes about them: the unattended span, heartbeats, each kill and restart, no duplicate PR, tag or release, the SonarQube gate and tests before every merge, code over label, and that the brief agrees with the events. It prints one `PASS|FAIL|SKIP` line per check and exits 1 on any failure. It now also checks [`runs/run2-pathe-2026-12-23/`](runs/run2-pathe-2026-12-23/). Its output on 23 Dec 2026 (exit 0):

```
SKIP  dry-run-2026-12-20  folder  dry run, hand-driven: run `npm run verify -- runs/dry-run-2026-12-20` to check it
PASS  6h-run-2026-12-21  unattended-span  2026-12-21T09:29:06Z to 2026-12-21T15:55:30Z, 6 h 26 min; longest stretch with no human action 6 h 26 min from 2026-12-21T09:29:06Z (0 human action(s); human action = a start the supervisor did not make, or SIGINT/SIGTERM)
PASS  6h-run-2026-12-21  heartbeats  35 heartbeat(s); largest gap between consecutive events 17 min 27 s (2026-12-21T15:00:16Z to 2026-12-21T15:17:44Z)
PASS  6h-run-2026-12-21  pull-the-plug  1 kill(s): 2026-12-21T12:54:05Z exit 137 (scheduled kill -9): restarted 2026-12-21T12:54:20Z, 15 s later, crew logged "process started" at 2026-12-21T12:54:21Z
PASS  6h-run-2026-12-21  no-duplicates  6 version(s), 6 PR(s) (#76 #78 #80 #83 #92 #95), 6 tag(s), 6 release(s): at most one PR, tag and release per version, no PR on two versions
PASS  6h-run-2026-12-21  gates-before-merge  6 shipped, each with SonarQube gate OK and tests passing before its merge step (6 run folder proof(s) agree): v1.5.5 proof at 2026-12-21T09:30:27.718Z, merge step 14 ms later; v1.5.6 proof at 2026-12-21T10:31:39.038Z, merge step 12 ms later; v1.6.0 proof at 2026-12-21T11:32:53.588Z, merge step 13 ms later; v2.0.0 proof at 2026-12-21T12:34:09.901Z, merge step 14 ms later; v2.1.0 proof at 2026-12-21T13:55:36.913Z, merge step 15 ms later; v2.1.1 proof at 2026-12-21T15:34:11.566Z, merge step 14 ms later
PASS  6h-run-2026-12-21  code-over-label  2 of 6 planned release(s) overruled the label: v2.0.0 (labels said fix, planned breaking; #81 labelled fix, code breaking: removed encodeQueryItem; added encodeQueryEntry), v2.1.0 (labels said fix, planned feature; #91 labelled fix, code feature: added ParsedPath)
PASS  6h-run-2026-12-21  brief-agrees  6 version(s) shipped in the events, all under Shipping: v1.5.5, v1.5.6, v1.6.0, v2.0.0, v2.1.0, v2.1.1
PASS  fault-injection-2026-12-22  unattended-span  2026-12-22T15:51:49Z to 2026-12-22T15:53:43Z, 1 min 54 s; longest stretch with no human action 1 min 50 s from 2026-12-22T15:51:49Z (2 human action(s); no supervisor.log: every process start and SIGINT/SIGTERM counts as a human action)
PASS  fault-injection-2026-12-22  heartbeats  0 heartbeat(s); largest gap between consecutive events 1 min 5 s (2026-12-22T15:52:26Z to 2026-12-22T15:53:31Z)
PASS  fault-injection-2026-12-22  pull-the-plug  effect merge: SIGKILL after the remote merge at 2026-12-22T15:53:36Z during v2.1.2 (shipper.merge_tag_release); restarted 3 s later, resumed v2.1.2 at step 7 of 8 (shipper.merge_tag_release); final count PASS in transcript-plug-check.txt: release PRs 1, tags 1, releases 1; earlier: FAIL in transcript-plug-after-merge.txt (release PRs 2, tags 1, releases 1)
PASS  fault-injection-2026-12-22  no-duplicates  1 version(s), 1 PR(s) (#102), 1 tag(s), 1 release(s): at most one PR, tag and release per version, no PR on two versions
PASS  fault-injection-2026-12-22  gates-before-merge  1 shipped, each with SonarQube gate OK and tests passing before its merge step (1 run folder proof(s) agree): v2.1.2 proof at 2026-12-22T15:53:31.688Z, merge step 16 ms later
PASS  fault-injection-2026-12-22  code-over-label  0 of 1 planned release(s) overruled the label
PASS  fault-injection-2026-12-22  brief-agrees  1 version(s) shipped in the events, all under Shipping: v2.1.2; also listed: v2.1.1 (shipped in an earlier run; dry-run-2026-12-20 shipped it at 2026-12-20T16:24:48Z, 6h-run-2026-12-21 shipped it at 2026-12-21T15:55:30Z, base tag of this folder's v2.1.2 plan)
PASS  run2-pathe-2026-12-23  unattended-span  2026-12-23T09:25:46Z to 2026-12-23T11:13:26Z, 1 h 47 min; longest stretch with no human action 1 h 47 min from 2026-12-23T09:25:46Z (1 human action(s); human action = a start the supervisor did not make, or SIGINT/SIGTERM)
PASS  run2-pathe-2026-12-23  heartbeats  9 heartbeat(s); largest gap between consecutive events 9 min 47 s (2026-12-23T10:09:48Z to 2026-12-23T10:19:35Z)
PASS  run2-pathe-2026-12-23  pull-the-plug  4 kill(s): 2026-12-23T09:31:35Z exit 137: restarted 2026-12-23T09:31:50Z, 15 s later, crew logged "process started" at 2026-12-23T09:31:51Z; 2026-12-23T09:35:38Z exit 137: restarted 2026-12-23T09:35:53Z, 15 s later, crew logged "process started" at 2026-12-23T09:35:54Z; 2026-12-23T09:57:34Z exit 137 (scheduled kill -9): restarted 2026-12-23T09:57:49Z, 15 s later, crew logged "process started" at 2026-12-23T09:57:50Z; 2026-12-23T10:09:19Z exit 137 (scheduled kill -9): restarted 2026-12-23T10:09:34Z, 15 s later, crew logged "process started" at 2026-12-23T10:09:35Z
PASS  run2-pathe-2026-12-23  no-duplicates  8 version(s), 8 PR(s) (#13 #17 #19 #22 #24 #28 #30 #35), 8 tag(s), 8 release(s): at most one PR, tag and release per version, no PR on two versions
PASS  run2-pathe-2026-12-23  gates-before-merge  8 shipped, each with SonarQube gate OK and tests passing before its merge step (8 run folder proof(s) agree): v1.1.3 proof at 2026-12-23T09:35:59.719Z, merge step 18 ms later; v2.0.0 proof at 2026-12-23T09:47:12.650Z, merge step 15 ms later; v3.0.0 proof at 2026-12-23T09:58:33.228Z, merge step 12 ms later; v4.0.0 proof at 2026-12-23T10:09:40.478Z, merge step 15 ms later; v4.1.0 proof at 2026-12-23T10:20:54.292Z, merge step 21 ms later; v4.1.1 proof at 2026-12-23T10:32:07.408Z, merge step 14 ms later; v4.1.2 proof at 2026-12-23T10:43:19.845Z, merge step 14 ms later; v4.1.3 proof at 2026-12-23T10:54:36.642Z, merge step 16 ms later
PASS  run2-pathe-2026-12-23  code-over-label  1 of 8 planned release(s) overruled the label: v2.0.0 (labels said feature, planned breaking; #15 labelled feature, code breaking: added Pathe, posix, win32)
PASS  run2-pathe-2026-12-23  brief-agrees  8 version(s) shipped in the events, all under Shipping: v1.1.3, v2.0.0, v3.0.0, v4.0.0, v4.1.0, v4.1.1, v4.1.2, v4.1.3
```

In run 2 the first two kills (09:31:35Z, 09:35:38Z) were the operator's manual kills; the line shows them without "(scheduled kill -9)".

`npm run verify -- runs/<name>` checks one folder, dry runs included.

**`npm run drill`** ([`scripts/drill.ts`](scripts/drill.ts), cases in [`src/drill/cases.ts`](src/drill/cases.ts)) runs 26 cases through the same API extraction, comparison and classification Scout uses. 14 of them are traps: a tool that trusts the PR label would get them wrong. It prints one line per case, saves `reports/drill.json`, and exits 1 on any wrong bump. Its summary line:

```
26/26 cases correct; a label-trusting tool would have got 14 wrong
```

A drill case found a real bug in the API diff: removing a union member could pass as non-breaking (bug 12 below). Cases D24 to D26 cover the namespace bug run 2 found (bug 14).

**`npm run backtest -- <cloned dirs> --pairs 12`** ([`scripts/backtest.ts`](scripts/backtest.ts)) runs Scout's API diff over real release pairs of libraries you have cloned with full tags, and saves [`reports/backtest.json`](reports/backtest.json). It never clones or fetches. See [Backtest](#backtest-scout-on-real-release-history).

**`npm run report -- runs/<name>`** ([`scripts/report.ts`](scripts/report.ts)) writes the morning report in five formats from one run folder into `runs/<name>/report/`. Nothing is sent. For the 6-hour run: [`dashboard.html`](runs/6h-run-2026-12-21/report/dashboard.html), [`slack.json`](runs/6h-run-2026-12-21/report/slack.json), [`discord.md`](runs/6h-run-2026-12-21/report/discord.md), [`digest.eml`](runs/6h-run-2026-12-21/report/digest.eml), [`voice-note.txt`](runs/6h-run-2026-12-21/report/voice-note.txt). With `--publish` it also copies the dashboard to [`docs/morning-brief.html`](docs/morning-brief.html).

**Optional delivery.** Set `MORNING_WEBHOOK_URL` and the crew POSTs the morning brief to it: Slack, Discord, or any other webhook ([`src/brief/deliver.ts`](src/brief/deliver.ts)). It is sent once per brief. The ledger records the delivery before the POST, so a restart never sends it twice. The URL is a secret and is never logged. A failed delivery does not fail the release.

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

What [`runs/dry-run-2026-12-20/night-shift.log`](runs/dry-run-2026-12-20/night-shift.log) (lines 193-198) showed in the dry run after a SIGKILL right after the merge (v2.1.1):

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

### Fault injection on the real fork (22 Dec 2026)

This is the mid-release proof. On 22 Dec 2026, 21:21-21:23 IST (15:51:49Z-15:53:43Z), `scripts/pull-the-plug.sh --after merge` ran the crew against the real fork with real GitHub, SonarQube Cloud and Tirion. Files: [`runs/fault-injection-2026-12-22/`](runs/fault-injection-2026-12-22/).

- Scout planned v2.1.2 from 6 merged PRs (#96-#101, one fix). Tirion wrote the changelog (session `sess_010530c0d614761d`). Shipper opened release PR #102.
- Prover: SonarQube gate OK and tests pass at 15:53:31Z. GitHub merged #102 at 15:53:35Z.
- At 15:53:36Z the crew sent itself SIGKILL, after the merge and before the ledger write ([`night-shift.log` line 19](runs/fault-injection-2026-12-22/night-shift.log)).
- The restart took over the stale lock at 15:53:39Z and "resumed v2.1.2 at step 7 of 8 (shipper.merge_tag_release)". It found the merge on GitHub, tagged and created the draft release, and shipped at 15:53:43Z.
- GitHub afterwards: 1 release PR, 1 tag, 1 draft release.

The script first printed `FAIL` with "release PRs 2" ([`transcript-plug-after-merge.txt`, line 55](runs/fault-injection-2026-12-22/transcript-plug-after-merge.txt)). The script was wrong, not the crew. It counted every PR with head `release/v2.1.2`, including #50, merged on 20 Dec into history that was rewritten before this run. The crew had already ignored #50 ("ignoring merged PR #50: its merge commit is no longer on main", [`night-shift.log` line 14](runs/fault-injection-2026-12-22/night-shift.log)). Tirion fixed the script to count the way the crew does and added `--check` (bug 13 below). `scripts/pull-the-plug.sh --check` then printed `PASS` and listed #50 as ignored ([`transcript-plug-check.txt`, lines 9-14](runs/fault-injection-2026-12-22/transcript-plug-check.txt)).

### Measured in the dry run

| Kill | Where | Restart | GitHub afterwards (PR / tag / release) |
|---|---|---|---|
| `kill -9` | v2.1.0, during Tirion's changelog (step 3) | took over the stale lock, resumed at step 3 | 1 / 1 / 1 |
| `kill -9` | v2.1.0, during Prover (step 6) | took over the stale lock, resumed at step 6 | 1 / 1 / 1 |
| `kill -9` | v2.1.0, 2 s into merge/tag/release (step 7) | took over the stale lock, resumed at step 7 | 1 / 1 / 1 |
| SIGKILL (fault injection) | v2.1.1, after GitHub confirmed the merge, before the ledger write ([log lines 193-197](runs/dry-run-2026-12-20/night-shift.log)) | adopted the merge: PASS | 1 / 1 / 1 |
| SIGKILL (fault injection) | v2.1.2, right after the tag was created ([log lines 222-226](runs/dry-run-2026-12-20/night-shift.log)) | PASS | 1 / 1 / 1 |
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

The dry run, the start of the 6-hour run, the drill, the fault-injection run and run 2 found fourteen bugs. Each fix was written by a Tirion session named in its commit message.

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
| 12 | Found by the drill (`npm run drill`, the case with a union member removed from an exported type): the API type check assigned both directions to declared variables, and an assignment narrows a union, so removing a union member could pass as non-breaking | two initialized consts per direction | `6bd7373` (sess_7bfb8f70c62d0016) |
| 13 | Found by the fault-injection run on 22 Dec: `scripts/pull-the-plug.sh` counted every PR with head `release/v2.1.2`, including #50 from the fork's history before the 21 Dec reset, and printed FAIL (2 release PRs), although the crew had correctly ignored #50 | count the way the crew does (open, or merged with the merge commit on main); add `--check` | `ac22f56` (sess_8410764718f89c1f) |
| 14 | Found by run 2 (aborted attempt 1, [`aborted-attempt-1/night-shift.log` line 4](runs/run2-pathe-2026-12-23/aborted-attempt-1/night-shift.log)): pathe's `src/index.ts` has `export * as default from "./path"`. Scout described the namespace export with `typeToString`, which printed `typeof import("<absolute temp checkout path>/src/path")`. The two sides are checked out in different temp directories, so the text never matched and every PR looked breaking, including "docs: fix typo". Only a second real library could find it; ufo has no namespace export | a namespace is described member by member: an added member is a feature; a removed or changed member is breaking, unless the TypeScript checker already proved it compatible as a top-level export; `normalize` strips absolute paths from `import("...")` type references. Tests in [`tests/api-diff-namespace.test.ts`](tests/api-diff-namespace.test.ts), drill cases D24-D26 | `f5372e7` (sess_67ec5f57b325d101, sess_e3262c0dc87d543f, sess_7ab52233ee440a95) |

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
| Tirion sessions that wrote the code | 29, each named in a commit message (stages 1-3, every fix, the backtest, and this docs pass; 28 before this docs pass). Count: `git log --format=%B \| grep -o 'sess_[0-9a-f]\{16\}' \| sort -u \| wc -l` |
| SonarQube Cloud, project `Thirumurugan-12_ship-night`, analysis of `0d2e152` (2026-12-23T09:37:59Z) | quality gate OK; 21,159 lines of code; 0 bugs, 0 vulnerabilities, 0 code smells, 0 security hotspots; 2.7% duplication; 0 open issues. The analysis of `caff630` then flagged 4 shell style issues (rule S7688, `[` instead of `[[`) in `runs/run2-pathe-2026-12-23/supervise.sh`, the operator script copied unchanged into the evidence; [`.sonarcloud.properties`](.sonarcloud.properties) now excludes `runs/**/*.sh` from analysis rather than editing the evidence |
| SonarQube issues on tonight's code | the analysis of `6c665f5` reported 11 issues (rule S8786, regexes with super-linear backtracking; the gate stayed OK). Tirion fixed all 11 in `65aefc5` (sess_8d4fc197e4416811), with no suppressions; the next analysis shows 0 issues. Earlier, S7727/S1529 turned the gate red (bug 9) |
| Tests | 529 passing in 35 files (vitest, `npm test`), at `0d2e152`; coverage 95.19% lines, 90.49% branches, 97.51% functions |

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
