# Ship Night, evidence for the judges

Every claim below links to the file that shows it. Commands run offline unless marked otherwise. Times are UTC unless marked IST.

## Stage 1 checklist

| Claim | Where to see it | How to check it |
|---|---|---|
| Public repository | this repository | Open it without signing in. |
| SonarQube Cloud quality gate on main | [SonarQube Cloud project `Thirumurugan-12_ship-night`](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) | The gate reads OK for main. Analysis of `65aefc5` (2026-12-22T16:21:40Z): 20,377 lines of code, 0 bugs, 0 vulnerabilities, 0 code smells, 0 security hotspots, 2.8% duplication, A ratings. |
| Built on Omega | [`src/crew.ts`](src/crew.ts), [`src/agents/`](src/agents/) | One Omega workflow, one `toolStep` per release step. See [README: Architecture](README.md#architecture). |
| 6-hour run log | [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log), [`supervisor.log`](runs/6h-run-2026-12-21/supervisor.log) | `npm run verify`: `unattended-span` prints 6 h 26 min with 0 human actions. |
| Pull-the-plug | [`runs/fault-injection-2026-12-22/`](runs/fault-injection-2026-12-22/), [`scripts/pull-the-plug.sh`](scripts/pull-the-plug.sh) | `npm run verify`: the `pull-the-plug` lines for both runs. See [README: Pull the plug](README.md#pull-the-plug). |
| Demo video | https://youtu.be/MvXI1BlyOdE | Watch it (network). |
| Feedback form submitted with the entry | not in this repository | Part of the hackathon submission, not a file here. |

## Sonar: Tirion built it

| Claim | Where to see it | How to check it |
|---|---|---|
| Every source file was written by a Tirion session named in its commit | the commit messages; the [bugs table](README.md#found-in-a-real-run-fixed-by-tirion) names commit and session per fix | `git log --grep='sess_' --format='%h %s'` lists the commits that name a session. |
| 24 Tirion sessions | the commit messages | `git log --format=%B \| grep -o 'sess_[0-9a-f]\{16\}' \| sort -u \| wc -l` prints 24. |
| Issues found and fixed visibly | [bugs table](README.md#found-in-a-real-run-fixed-by-tirion), row 9 (`95a8696`, S7727/S1529 turned the gate red); [README: Measured](README.md#measured) | The analysis of `6c665f5` reported 11 issues (rule S8786, regexes with super-linear backtracking; gate still OK). Tirion fixed all 11 in `65aefc5` (sess_8d4fc197e4416811), with no suppressions. `git show 65aefc5`; the next SonarQube analysis shows 0 issues. |
| The gate runs on real code | [SonarQube Cloud project](https://sonarcloud.io/summary/overall?id=Thirumurugan-12_ship-night) | 20,377 lines of code analysed; gate OK on `65aefc5`. |
| Tested | [`tests/`](tests/) | `npm test`: 497 tests passing in 33 files; coverage 95.16% lines, 90.44% branches, 97.55% functions. |

## Future AGI

| Claim | Where to see it | How to check it |
|---|---|---|
| Roles and handoffs | `RELEASE_STEPS` in [`src/ledger/store.ts` line 7](src/ledger/store.ts#L7), used by [`src/crew.ts`](src/crew.ts); the agents in [`src/agents/`](src/agents/) | Eight steps: `scout.plan`, `drafter.branch`, `drafter.changelog`, `drafter.push`, `shipper.open_pr`, `prover.verify`, `shipper.merge_tag_release`, `shipper.brief`. Each run folder holds the handoff files, e.g. [`runs/fault-injection-2026-12-22/run-2026-12-22T15-51-49-807Z/`](runs/fault-injection-2026-12-22/run-2026-12-22T15-51-49-807Z/): `plan.json`, `draft.json`, `pr.json`, `proof.json`, `ship.json`. |
| No finished work is repeated after a restart | [`transcript-plug-after-merge.txt`](runs/fault-injection-2026-12-22/transcript-plug-after-merge.txt) (SIGKILL at line 23, "resumed v2.1.2 at step 7 of 8" at line 47); [`transcript-plug-check.txt`](runs/fault-injection-2026-12-22/transcript-plug-check.txt) (PASS at line 14); the [effects table](README.md#pull-the-plug) | `npm run verify`: `fault-injection-2026-12-22 pull-the-plug` and `no-duplicates` (1 PR #102, 1 tag, 1 release). The check is `checkPullThePlug` in [`src/verify/checks.ts` line 283](src/verify/checks.ts#L283). |
| Long unattended run | [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log) | `npm run verify`: 2026-12-21T09:29:06Z to 15:55:30Z, 6 h 26 min, 0 human actions, 35 heartbeats, 6 releases, 6 PRs (#76 #78 #80 #83 #92 #95), no duplicates. |

## The Best rung

| Claim | Where to see it | How to check it |
|---|---|---|
| Every code change goes to Tirion | `writeChangelog` in [`src/agents/drafter.ts` line 145](src/agents/drafter.ts#L145) (the scoped changelog and bump prompt); the repair loop in [`src/agents/prover.ts` line 244](src/agents/prover.ts#L244), prompt built in [`src/tirion/repair.ts`](src/tirion/repair.ts) | Each release in the logs has a `tirion ... finished (session sess_...)` line, e.g. [`runs/6h-run-2026-12-21/night-shift.log`](runs/6h-run-2026-12-21/night-shift.log). Anything Tirion changes outside the allowed files is reverted and the step refused. |
| Nothing merges until SonarQube passes | `passes` in [`src/agents/prover.ts` line 115](src/agents/prover.ts#L115) (gate OK and tests pass); `shipRelease` merges only on a passing proof, [`src/agents/shipper.ts` line 118](src/agents/shipper.ts#L118) | `npm run verify`: `gates-before-merge` (6 of 6 in the 6-hour run, 1 of 1 in the fault-injection run, each proof before its merge step). The check is `checkGatesBeforeMerge` in [`src/verify/checks.ts` line 423](src/verify/checks.ts#L423). |
| Code over label | [`src/agents/scout.ts`](src/agents/scout.ts), [`src/drill/cases.ts`](src/drill/cases.ts) | `npm run drill` prints `23/23 cases correct; a label-trusting tool would have got 14 wrong`. `npm run verify`: `code-over-label` shows v2.0.0 and v2.1.0 overruled the `fix` label in the 6-hour run. |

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
- The night is six releases, because the target is a replay of a real library's history ([`scripts/feeder.ts`](scripts/feeder.ts)) at one batch an hour.
- The crew gates on SonarQube and repairs what the gate flags in its own release changes. It does not close pre-existing SonarQube issues in the target.
- The last 6-hour cycle took 55 minutes (15:00Z to 15:55Z) because two GitHub calls timed out and were retried.
- Draft releases on the fork are only visible to the repo owner. The brief and the [release PRs](https://github.com/Thirumurugan-12/ufo/pulls?q=is%3Apr) are the public proof.
