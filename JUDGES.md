# Ship Night, evidence for the judges

Every claim below links to the file that shows it. Commands run offline unless marked otherwise. Times are UTC unless marked IST.

## Stage 1 checklist

| Claim | Where to see it | How to check it |
|---|---|---|
| Public repository | this repository | Open it without signing in. |
| SonarQube Cloud quality gate on main | [SonarQube Cloud project `Thirumurugan-12_ship-night`](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) | The gate reads OK for main. Analysis of `0d2e152` (2026-12-23T09:37:59Z): 21,159 lines of code, 0 bugs, 0 vulnerabilities, 0 code smells, 0 security hotspots, 2.7% duplication, 0 open issues. |
| Built on Omega | [`src/crew.ts`](src/crew.ts), [`src/agents/`](src/agents/) | One Omega workflow, one `toolStep` per release step. See [README: Architecture](README.md#architecture). |
| 6-hour run log | [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log), [`supervisor.log`](runs/6h-run-2026-12-21/supervisor.log) | `npm run verify`: `unattended-span` prints 6 h 26 min with 0 human actions. |
| Pull-the-plug | [`runs/fault-injection-2026-12-22/`](runs/fault-injection-2026-12-22/), [`scripts/pull-the-plug.sh`](scripts/pull-the-plug.sh) | `npm run verify`: the `pull-the-plug` lines for the 6-hour run, the fault-injection run and run 2. See [README: Pull the plug](README.md#pull-the-plug). |
| Demo video | https://youtu.be/MvXI1BlyOdE | Watch it (network). |
| Feedback form submitted with the entry | not in this repository | Part of the hackathon submission, not a file here. |

## Sonar: Tirion built it

| Claim | Where to see it | How to check it |
|---|---|---|
| Every source file was written by a Tirion session named in its commit | the commit messages; the [bugs table](README.md#found-in-a-real-run-fixed-by-tirion) names commit and session per fix | `git log --grep='sess_' --format='%h %s'` lists the commits that name a session. |
| 29 Tirion sessions, including this docs pass | the commit messages | `git log --format=%B \| grep -o 'sess_[0-9a-f]\{16\}' \| sort -u \| wc -l` prints 29 once this docs pass is committed (28 before it). |
| A bug only a second library could find | [bugs table](README.md#found-in-a-real-run-fixed-by-tirion), row 14; [`runs/run2-pathe-2026-12-23/aborted-attempt-1/night-shift.log` line 4](runs/run2-pathe-2026-12-23/aborted-attempt-1/night-shift.log) (every PR planned breaking); [`tests/api-diff-namespace.test.ts`](tests/api-diff-namespace.test.ts) | Scout printed pathe's namespace export with an absolute temp path, so every PR looked breaking. Fixed in `f5372e7` (sess_67ec5f57b325d101, sess_e3262c0dc87d543f, sess_7ab52233ee440a95). `npm test`; `npm run drill` cases D24-D26. |
| Issues found and fixed visibly | [bugs table](README.md#found-in-a-real-run-fixed-by-tirion), row 9 (`95a8696`, S7727/S1529 turned the gate red); [README: Measured](README.md#measured) | The analysis of `6c665f5` reported 11 issues (rule S8786, regexes with super-linear backtracking; gate still OK). Tirion fixed all 11 in `65aefc5` (sess_8d4fc197e4416811), with no suppressions. `git show 65aefc5`; the next SonarQube analysis shows 0 issues. |
| The gate runs on real code | [SonarQube Cloud project](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) | 21,159 lines of code analysed; gate OK on `0d2e152`. |
| Tested | [`tests/`](tests/) | `npm test`: 529 tests passing in 35 files; coverage 95.19% lines, 90.49% branches, 97.51% functions. |

## Future AGI

| Claim | Where to see it | How to check it |
|---|---|---|
| Roles and handoffs | `RELEASE_STEPS` in [`src/ledger/store.ts` line 7](src/ledger/store.ts#L7), used by [`src/crew.ts`](src/crew.ts); the agents in [`src/agents/`](src/agents/) | Eight steps: `scout.plan`, `drafter.branch`, `drafter.changelog`, `drafter.push`, `shipper.open_pr`, `prover.verify`, `shipper.merge_tag_release`, `shipper.brief`. Each run folder holds the handoff files, e.g. [`runs/fault-injection-2026-12-22/run-2026-12-22T15-51-49-807Z/`](runs/fault-injection-2026-12-22/run-2026-12-22T15-51-49-807Z/): `plan.json`, `draft.json`, `pr.json`, `proof.json`, `ship.json`. |
| No finished work is repeated after a restart | [`transcript-plug-after-merge.txt`](runs/fault-injection-2026-12-22/transcript-plug-after-merge.txt) (SIGKILL at line 23, "resumed v2.1.2 at step 7 of 8" at line 47); [`transcript-plug-check.txt`](runs/fault-injection-2026-12-22/transcript-plug-check.txt) (PASS at line 14); the [effects table](README.md#pull-the-plug) | `npm run verify`: `fault-injection-2026-12-22 pull-the-plug` and `no-duplicates` (1 PR #102, 1 tag, 1 release). The check is `checkPullThePlug` in [`src/verify/checks.ts` line 283](src/verify/checks.ts#L283). |
| Long unattended run | [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log) | `npm run verify`: 2026-12-21T09:29:06Z to 15:55:30Z, 6 h 26 min, 0 human actions, 35 heartbeats, 6 releases, 6 PRs (#76 #78 #80 #83 #92 #95), no duplicates. |
| Run 2: a second library, kills mid-release | [`runs/run2-pathe-2026-12-23/`](runs/run2-pathe-2026-12-23/): [`supervisor.log`](runs/run2-pathe-2026-12-23/supervisor.log), [`night-shift.log`](runs/run2-pathe-2026-12-23/night-shift.log); [README: Run 2](README.md#run-2-a-second-real-library-10-minute-cycles) | `npm run verify`: 2026-12-23T09:25:46Z to 11:13:26Z, 1 h 47 min, 8 releases (v1.1.3 to v4.1.3), 0 refused, 8 PRs (#13 #17 #19 #22 #24 #28 #30 #35), no duplicates. Scheduled kill A at 09:57:34Z during Tirion's changelog (step 3) and kill B at 10:09:19Z during Prover's gate wait (step 6); each resumed at the step it was killed in and shipped. |

## The Best rung

| Claim | Where to see it | How to check it |
|---|---|---|
| Every code change goes to Tirion | `writeChangelog` in [`src/agents/drafter.ts` line 145](src/agents/drafter.ts#L145) (the scoped changelog and bump prompt); the repair loop in [`src/agents/prover.ts` line 244](src/agents/prover.ts#L244), prompt built in [`src/tirion/repair.ts`](src/tirion/repair.ts) | Each release in the logs has a `tirion ... finished (session sess_...)` line, e.g. [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log). Anything Tirion changes outside the allowed files is reverted and the step refused. |
| Nothing merges until SonarQube passes | `passes` in [`src/agents/prover.ts` line 115](src/agents/prover.ts#L115) (gate OK and tests pass); `shipRelease` merges only on a passing proof, [`src/agents/shipper.ts` line 118](src/agents/shipper.ts#L118) | `npm run verify`: `gates-before-merge` (6 of 6 in the 6-hour run, 1 of 1 in the fault-injection run, 8 of 8 in run 2, each proof before its merge step). The check is `checkGatesBeforeMerge` in [`src/verify/checks.ts` line 423](src/verify/checks.ts#L423). |
| Code over label | [`src/agents/scout.ts`](src/agents/scout.ts), [`src/drill/cases.ts`](src/drill/cases.ts) | `npm run drill` prints `26/26 cases correct; a label-trusting tool would have got 14 wrong`. `npm run verify`: `code-over-label` shows v2.0.0 and v2.1.0 overruled the `fix` label in the 6-hour run. |
| Scout on real release history | [`reports/backtest.json`](reports/backtest.json), [`scripts/backtest.ts`](scripts/backtest.ts); [README: Backtest](README.md#backtest-scout-on-real-release-history) | 72 release pairs from 6 libraries: 50 agree, 14 Scout stricter, 8 maintainers bigger, 0 errors. 3 of the 14 are real semver slips: pathe v2.0.0 → v2.0.1 removed the type `Pathe` in a patch; ufo v1.6.1 → v1.6.2 added the type `ParsedPath` in a patch; ohash v2.0.7 → v2.0.8 added `isEqual` in a patch. Reproduce: `npm run backtest -- <cloned dirs> --pairs 12` (it never clones or fetches). |

## Would a team leave it running?

| Claim | Where to see it | How to check it |
|---|---|---|
| One writer at a time | `acquireLock` in [`src/ledger/lock.ts` line 204](src/ledger/lock.ts#L204) | Every restart in the logs says "took over a stale lock", e.g. [`runs/6h-run-2026-12-21/night-shift.log` line 104](runs/6h-run-2026-12-21/night-shift.log). |
| Remote check before every write | `ensureEffect` in [`src/ledger/effects.ts` line 117](src/ledger/effects.ts#L117); the `ensure*` functions in [`src/github/`](src/github/) | [README: Pull the plug](README.md#pull-the-plug), effects table. |
| Refuses rather than guesses | a tag on another commit is refused, [`src/github/tags.ts`](src/github/tags.ts); after 3 failed repair rounds Prover refuses and the PR stays open with a comment, [`src/agents/shipper.ts` line 100](src/agents/shipper.ts#L100); refusals are never retried, [`src/crew.ts` line 43](src/crew.ts#L43) | `npm test`. |
| No call can hang the night | [README: How to run](README.md#how-to-run) | Bug 4 in the [bugs table](README.md#found-in-a-real-run-fixed-by-tirion). |
| Honest limits | [below](#honest-limits) | |

## Morning report

| Claim | Where to see it | How to check it |
|---|---|---|
| A morning brief a person can read | [`docs/morning-brief.html`](docs/morning-brief.html) ([preview](https://htmlpreview.github.io/?https://github.com/Thirumurugan-12/ship-night/blob/main/docs/morning-brief.html)), [`runs/6h-run-2026-12-21/morning-brief.md`](runs/6h-run-2026-12-21/morning-brief.md) | `npm run verify`: `brief-agrees` (every shipped version is under Shipping). |
| Five formats from one run folder | [`dashboard.html`](runs/6h-run-2026-12-21/report/dashboard.html), [`slack.json`](runs/6h-run-2026-12-21/report/slack.json), [`discord.md`](runs/6h-run-2026-12-21/report/discord.md), [`digest.eml`](runs/6h-run-2026-12-21/report/digest.eml), [`voice-note.txt`](runs/6h-run-2026-12-21/report/voice-note.txt); [`scripts/report.ts`](scripts/report.ts) | `npm run report -- runs/6h-run-2026-12-21`. Nothing is sent. |
| Optional webhook, sent once | `deliverBriefOnce` in [`src/brief/deliver.ts` line 214](src/brief/deliver.ts#L214) | Set `MORNING_WEBHOOK_URL` (Slack, Discord or any webhook). The ledger records the delivery before the POST, so a restart never sends it twice. The URL is never logged. |

## Honest limits

- The 6-hour run's scheduled `kill -9` at 18:24 IST (12:54:05Z) landed between releases, while the crew waited for its next cycle. It proves restart and resume of the loop, not mid-release recovery. The mid-release proof is the [fault-injection run on the real fork](README.md#fault-injection-on-the-real-fork-22-dec-2026) (killed after GitHub merged PR #102, before the ledger write; resumed at step 7 of 8) and the dry run's crashes after merge and after tag ([`runs/dry-run-2026-12-20/night-shift.log`](runs/dry-run-2026-12-20/night-shift.log), lines 193-197 and 222-226).
- `scripts/pull-the-plug.sh` first printed FAIL in the fault-injection run because it counted stale PR #50 from rewritten history. The crew had ignored #50. Tirion fixed the script's count (bug 13).
- The night is six releases, because the target is a replay of a real library's history ([`scripts/feeder.ts`](scripts/feeder.ts)) at one batch an hour. Run 2 shipped 8 releases in 1 h 47 min with both scheduled kills mid-release.
- Run 2 is 1 h 47 min, not 6 hours. The operator stopped it by hand with SIGTERM at 11:13:25Z when upstream pathe ran out ([`supervisor.log`](runs/run2-pathe-2026-12-23/supervisor.log) line 14). Run 1 remains the 6-hour evidence.
- Run 2 had operator errors: an aborted first attempt (namespace bug, wrong release PR #11 closed by hand), a stop command that missed the supervisor, and a `.env` copied from run 1 with the wrong SonarQube key, which led to two manual kills. See [README: What went wrong in run 2](README.md#run-2-a-second-real-library-10-minute-cycles).
- The backtest uses API evidence only, no labels. 11 of its 72 pairs are false alarms, where Scout asks for a needless major. unjs/scule could not be analysed: extracting its template-literal types ran the TypeScript printer out of memory.
- The crew gates on SonarQube and repairs what the gate flags in its own release changes. It does not close pre-existing SonarQube issues in the target.
- The last 6-hour cycle took 55 minutes (15:00Z to 15:55Z) because two GitHub calls timed out and were retried.
- Draft releases on the fork are only visible to the repo owner. The brief and the [release PRs](https://github.com/Thirumurugan-12/ufo/pulls?q=is%3Apr) are the public proof.
