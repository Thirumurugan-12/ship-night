# test-integrity: a Checkmate entry

**Track 02, Keep Your Agent in Check.** A Check that fails a pull request which quietly weakens the tests instead of deleting them.

Chainguard Checks' own example catches an agent that *deletes* a failing test. This catches the agent that keeps the test and takes the teeth out: adds `.skip`, swaps a real assertion for `toBeTruthy()`, wraps one in `try/catch {}`, guts the body while the name stays, or adds `--passWithNoTests` so the runner never fails.

Full documentation: **[checks/README.md](checks/README.md)**. The Check is [`.chainguard/ci.yaml`](.chainguard/ci.yaml) plus [checks/test_integrity.py](checks/test_integrity.py). Twelve unit tests in [checks/test_integrity_test.py](checks/test_integrity_test.py).

## Why it exists

This repository is an overnight release crew. An agent works in it while nobody is watching, and the cheapest way out of a red test is to make it green without fixing anything. A deleted test shows up in a diff and a reviewer stops. A weakened test shows up as a one-line change that reads like tidy-up.

The rule: **a pull request may add tests, and may not subtract them quietly.**

## What it catches

| Rule | Example it fails |
| --- | --- |
| TI001 | `it.skip(...)`, `.only(...)`, `@pytest.mark.skip`, `t.Skip(`, `#[ignore]` |
| TI002 | assertions removed: nothing assert-shaped added back, or a test that made three assertions now makes one |
| TI003 | `expect(x).toBeTruthy()`, `expect(true).toBe(true)`, `assert True` |
| TI004 | `try { expect(...) } catch {}`, `except: pass` |
| TI005 | a test keeps its name and loses all three of its assertions |
| TI006 | a test or its file is gone |
| TI007 | `--passWithNoTests`, `--forceExit`, `\|\| true`, `continue-on-error: true`, a coverage threshold lowered |

Every finding gives `file:line`, the offending line, and the fix, so the agent that opened the pull request can repair it from the check log alone. That is the "Keep Your Agent in Check" part: the output is written for the agent, not only for a human.

## Install it in your repo

Copy `.chainguard/ci.yaml` and `checks/test_integrity.py`. No dependencies, no network, no config. [checks/README.md](checks/README.md) has the details, the allowlist, advisory mode, and the honest list of what it misses.

## How it scores against the scorecard

- **Useful to others (30).** Every repo with tests and a coding agent has this problem, and nothing in the example catalogue covers weakening: the security examples scan for secrets, packages and Dockerfiles. The log is written for the agent that caused it.
- **Easy to reuse (20).** Two files, no config, no packages beyond `git` and `python-3.13`, no network. Copy it, push a branch, it runs.
- **Well built (20).** Twelve unit tests build throwaway repos and plant each weakening, plus the two cases that must stay quiet. Every rule reports a real line number. It fails open, with a printed reason, when the environment gives it no base commit, so it cannot block an unrelated merge.
- **Original idea (20).** The census pass: it parses the base and head version of each changed test file, counts assertions per named test, and compares. No single line looks suspicious when a test goes from three assertions to none, so no grep finds it.
- **Clear demo (10).** Three minutes, one planted pull request, fail then pass, then the same Check in a second repo. Script below.

## Demo script (3:00, hard cut)

**Before recording.** Two browser tabs: PR #2 "Files changed", and its Checks run. One terminal already inside a *second* repository (any small repo with tests) with the two files copied in, on a branch, ready to plant. Font size up. Nothing else open.

| Time | Shot | Line |
| --- | --- | --- |
| 0:00 | Face or terminal | "Agents open pull requests now. When a test goes red, the cheapest fix is to weaken it, and a weakened test looks like tidy-up in the diff. This Check fails that pull request." |
| 0:15 | `.chainguard/ci.yaml`, five lines | "It is a Chainguard Check: one YAML file and one Python file. No network, no services, so it runs in the sealed VM." |
| 0:30 | PR #2, first commit, failing check | "Here is a pull request from an agent. The semver test went red, so it deleted two assertions, kept one that only checks the result is truthy, and marked another test skipped. Green suite, three lines changed." |
| 0:50 | Check log | Read the two findings aloud, including the fix line. "That last line is for the agent, not for me." |
| 1:15 | Second commit, passing check | "Restored, and it passes. It is not a 'no test changes' rule: the next commit adds an assertion and still passes." |
| 1:35 | Check log, census finding | "This is the part a grep cannot do. No single line here is wrong, but this test went from three assertions to one, so it fails and says so." |
| 2:00 | Second repo terminal | Copy in the two files, change `it(` to `it.skip(`, push. "Same files, different project, nothing to configure." Show the failing check there. |
| 2:35 | Back to the Check | "What it misses: a test that still asserts the wrong value, and a mock that makes a test meaningless. Those are the next two Checks, not bugs in this one. It fails open if it has no base commit, so it never blocks an unrelated merge. MIT licensed, two files, install is a copy." |
| 2:55 | End card | Repo link and the rules table. |

Say "for agents" at least twice: the scorecard rewards a Check that shows the agent what to fix.

## What happens during the window (28 to 31 January)

Their rule 07 says existing projects are welcome but only the new work is judged, so the four days have to produce visible new work, not a re-recording of this one.

- **Thu 28: get it running and make the output machine-readable.** Connect the repo to Checks, get the Check running on PR #2 for real. Add a `--json` mode so an agent can parse findings instead of scraping the log, and a `chainctl checks validate` pass. Tag v0.1.
- **Fri 29: the two Checks this one deliberately does not cover.** `mock-of-subject`: a new `vi.mock`/`jest.mock`/`unittest.mock.patch` of the module under test, which is the weakening this Check misses on purpose. `coverage-delta`: a pull request that adds code under `src/` and touches no test at all. Both reuse the census parser, so they are cheap.
- **Sat 30: portability.** Copy the folder into three real public repositories as forks, open a pull request in each, fix whatever breaks, and write down what had to change. That note is what the "easy to reuse" score actually rests on.
- **Sun 31: the agent loop.** `chainctl checks mcp` plus a prompt where Claude Code runs the checks before it opens a pull request, reads the finding, and fixes its own work. Record that: an agent fixing itself against this Check is a stronger demo than a static log, and it is explicitly one of their suggested ideas.

## Before submitting

- [ ] WeMakeDevs account signed in, entry form filled with the Chainguard Organization UID
- [ ] Repo connected to Chainguard Checks, and a real run on the planted PR
- [ ] Demo video recorded, under 3 minutes, uploaded somewhere public
- [ ] Repo, video and README open in a private window to confirm anyone can see them
- [ ] Licence file present (MIT, already in this repo)
- [ ] A few lines of feedback on Checks, as the submission asks

## Licence

MIT, the same as the rest of this repository.
