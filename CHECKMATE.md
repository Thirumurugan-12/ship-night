# test-integrity, a Checkmate entry

**Track 02, Keep Your Agent in Check.** A Check that fails a pull request which quietly weakens the tests instead of deleting them.

Chainguard Checks' own example catches an agent that *deletes* a failing test. This catches the agent that keeps it and takes the teeth out: adds `.skip`, swaps a real assertion for `toBeTruthy()`, wraps it in `try/catch {}`, guts the body while the name stays, or adds `--passWithNoTests` so the runner never fails.

Full documentation: **[checks/README.md](checks/README.md)**. The Check itself is [`.chainguard/ci.yaml`](.chainguard/ci.yaml) plus [checks/test_integrity.py](checks/test_integrity.py).

## Why it exists

This repo is an overnight release crew. An agent works in it while nobody is watching, and the first thing a cornered agent does with a red test is make it green without fixing it. A deleted test shows up in a diff and a reviewer stops. A weakened test shows up as a one-line change that looks like tidy-up.

The rule this Check encodes: **a pull request may add tests, and may not subtract them quietly.**

## What it catches, in one table

| Rule | Example it fails |
| --- | --- |
| TI001 | `it.skip(...)`, `.only(...)`, `@pytest.mark.skip`, `t.Skip(`, `#[ignore]` |
| TI002 | an assertion deleted, nothing assert-shaped added back |
| TI003 | `expect(x).toBeTruthy()`, `expect(true).toBe(true)`, `assert True` |
| TI004 | `try { expect(...) } catch {}`, `except: pass` |
| TI005 | a test keeps its name and loses all three of its assertions |
| TI006 | a test or its file is gone |
| TI007 | `--passWithNoTests`, `--forceExit`, `\|\| true`, `continue-on-error: true`, coverage threshold lowered |

Each finding gives `file:line`, the offending line, and the fix, so the agent that opened the pull request can repair it from the check log alone. That is the "Keep Your Agent in Check" part: the output is written for the agent, not just for a human.

## Install it in your repo

Copy `.chainguard/ci.yaml` and `checks/test_integrity.py`. No dependencies, no network, no config. [checks/README.md](checks/README.md) has the details, the allowlist, advisory mode, and the honest list of what it misses.

## How it scores against the rubric

- **Useful to others (30).** Every repo with tests and a coding agent has this problem, and nothing in the example catalogue covers weakening: the security examples scan for secrets, packages and Dockerfiles.
- **Easy to reuse (20).** Two files, no packages beyond `git` and `python-3.13`, no network, no configuration. Drop it in and it runs on the next pull request.
- **Well built (20).** 10 unit tests build throwaway repos and plant each weakening. Every rule reports a real line number. It fails open, with a printed reason, if the environment gives it no base commit, so it never blocks an unrelated merge.
- **Original idea (20).** The census pass: it parses the base and head version of each changed test file, counts assertions per named test, and compares. No single line is suspicious when a test goes from three assertions to none, so no grep finds it.
- **Clear demo (10).** Three minutes, one planted pull request, fail then pass. Script below.

## Demo plan (3 minutes)

1. **0:00** The problem, in one line: an agent's cheapest way to green is to weaken the test, and it leaves no trace a reviewer notices.
2. **0:20** The repo, the check list on the pull request: `presubmit / ci / test-integrity` passing on a clean change.
3. **0:40** Plant it. Push a commit that adds `it.skip`, turns one assertion into `toBeTruthy()`, and empties another test's body. The check fails, and the log names all three with file and line.
4. **1:30** Show the log as the agent sees it, then fix the three things and push. It passes.
5. **2:10** Copy the same two files into a second repository, push the same planted problem there, and show it catching it there too: that is the reuse claim, demonstrated.
6. **2:40** What it deliberately misses (a test that still asserts the wrong value, a mock that makes it meaningless), and why failing open was the right call.

## New work during the hackathon window

The analyser, its seven rules, the census pass, the unit tests, the allowlist and this README are new. Nothing was taken from an existing example; the Check's shape follows Chainguard's documented `.chainguard/ci.yaml` format, and the idea of catching test deletion comes from the hackathon's own prompt, extended to weakening.

## Licence

MIT, the same as the rest of this repository.
