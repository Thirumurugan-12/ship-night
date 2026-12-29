# test-integrity

A Chainguard Check that fails a pull request which **weakens the tests** instead of deleting them.

An agent that breaks a test has three ways out. It can delete the test, which a reviewer notices. It can fix the code. Or it can weaken the test until it passes, which nobody notices. This Check looks for the third one.

The rule it encodes: **a pull request may add tests, and may not subtract them quietly.**

## What it catches

| Rule | What it sees |
| --- | --- |
| TI001 | A skip marker added: `.skip(`, `.only(`, `xit(`, `fdescribe(`, `it.todo(`, `@pytest.mark.skip`, `@pytest.mark.xfail`, `t.Skip(`, `#[ignore]`, `@Ignore`, `markTestSkipped` |
| TI002 | Assertions removed: an assertion deleted with nothing assert-shaped added back, or a named test that used to make three assertions now makes one |
| TI003 | An assertion replaced by a tautology: `expect(x).toBeTruthy()`, `expect(true).toBe(true)`, `assert True`, `assertIsNotNone` |
| TI004 | An assertion swallowed by a handler that does nothing: `catch {}`, `except: pass` |
| TI005 | A test keeps its name and loses every assertion it used to make |
| TI006 | A test is gone: its name disappears, or its whole file is deleted |
| TI007 | The runner told to look away: `--passWithNoTests`, `--forceExit`, `\|\| true` after the test command, `continue-on-error: true`, `--deselect`, `xfail_strict = false`, a coverage threshold lowered, coverage turned off |

Each finding names the file and line, quotes the line, and says what to do about it, so the agent that wrote the pull request can fix it without a human reading the log.

```
test-integrity: 3 finding(s) in 1 reviewed file(s), base f76095736b

  TI001 skip marker added                          tests/cart.test.ts:10
        it.skip("rejects a negative price", () => {
        adds a .skip() marker
        fix: remove the skip marker and fix the behaviour it was hiding, or move the skip into its own PR with a reason

  TI003 assertion replaced by a tautology          tests/cart.test.ts:11
        expect(true).toBeTruthy();
        asserts nothing about the value
        fix: assert the value the test used to assert, not that something exists

  TI005 test body gutted                           tests/cart.test.ts:5
        test 'applies the discount' keeps its name and loses all 3 assertion(s)
        fix: restore the assertions this test used to make
```

## What it deliberately misses

This is a diff and file analyser. It does not run the tests, and it cannot see intent.

- **A test that still asserts, but asserts the wrong thing.** `toBe(90)` changed to `toBe(100)` reads as a normal assertion. Only a human or a mutation tester catches that.
- **Mocks that make a test meaningless.** A new `vi.mock` of the module under test, or a fixture that always returns the expected value, is a real weakening and this Check passes it. (This is the next Check to write, not a bug in this one.)
- **Assertions in a language or framework it does not parse per test.** It understands JavaScript/TypeScript, Python, Go and Ruby test files well enough to count assertions per named test, and treats anything else as one file-level pseudo-test. That still catches deletions and skip markers, but not per-test gutting.
- **A weakening spread across two pull requests.** It compares one pull request against its base, by design.
- **A test file that is only renamed or moved.** Git reports that as a rename with no content change, so there is no diff to read and the Check passes.
- **A repo where the base commit is not available** (a shallow clone with no history). It says so and passes rather than blocking.

### The one false positive to expect

Merging several assertions into one, such as replacing three `expect` lines with a single `toEqual` on a whole object, reads as "went from 3 assertions to 1" (TI002). That is the trade this Check makes: it would rather ask a question than let a real weakening through. Answer it with the allowlist, or split the assertion.

Failing open is deliberate too: a guard that breaks unrelated pull requests gets deleted from a repo within a week.

## Add it to another project

Copy two things:

```
.chainguard/ci.yaml          the check definition
checks/test_integrity.py     the analyser
```

Nothing else is needed. No dependencies, no network, no configuration.

```yaml
# .chainguard/ci.yaml
version: 1
environment:
  packages: [git, python-3.13]
checks:
  test-integrity:
    cmd: [python3, checks/test_integrity.py]
    timeout: 5m
```

If your repo already has a `.chainguard/ci.yaml`, add the `test-integrity` block under `checks:` and add `git` and `python-3.13` to `environment.packages`. If your checks live in `.chainguard/ci/` (the directory layout), put the block in its own file there instead, such as `.chainguard/ci/test-integrity.yaml`, and leave `.chainguard/ci.yaml` out.

Do not drop other files directly in `.chainguard/`: a file that is not `.yaml` there makes the single-file layout invalid. That is why the analyser lives in `checks/`.

### What you have to change

- **The path.** If you put the analyser somewhere other than `checks/test_integrity.py`, change the `cmd`.
- **Nothing else**, unless you want to tune it:
  - **Allowlist.** Copy `checks/test-integrity.allow.example` to `.chainguard/test-integrity.allow` and list one glob per line for a weakening you accept on purpose. `#` starts a comment, so each exception carries its reason. Use it for vendored and generated suites, not for your own tests.
  - **Advisory mode.** Add `advisory: true` to the check to report without blocking the merge. Worth doing for the first week in a repo with existing debt.
  - **Scope.** It only looks at files it recognises as tests (`tests/`, `__tests__/`, `*.test.ts`, `*.spec.ts`, `test_*.py`, `*_test.go`, `*_spec.rb`, JUnit) and at runner config (`package.json`, `vitest.config.*`, `jest.config.*`, `pytest.ini`, `pyproject.toml`, `tox.ini`, `.github/workflows/*`). If your tests live somewhere unusual, add a pattern to `TEST_FILE_RE` at the top of the analyser.

### Try it in thirty seconds

```bash
git checkout -b weaken-a-test
# change it("...") to it.skip("..."), or delete one expect line
git commit -am "see what happens"
git push -u origin weaken-a-test
```

The Check fails on the pull request and names the line. Fix it, push again, it passes.

## How it works

1. `CHAINGUARD_BASE_REVISION` is the base commit Chainguard Checks sets for the run. `git diff` against it is the pull request's own change.
2. Line-level rules read the added and removed lines of test files and runner config, with `file:line` positions taken from the diff hunks.
3. A census pass parses the base and head version of each changed test file, counts assertions per named test, and compares the two. That is what catches a test whose body was gutted while its name stayed: no single line looks wrong, but the test went from three assertions to none.
4. Exit 1 with findings, exit 0 when the tests only got stronger, when the change touches no tests, or when the environment gives it nothing to compare.

Python 3, standard library only. No network, no loopback, no services: it runs inside the sealed microVM.

## Tests

```bash
python3 -m unittest discover -s checks -p 'test_integrity_test.py'
```

Twelve unit tests build throwaway git repositories and check both directions: each of the seven rules fires on a planted weakening with the right line number, the census catches an assertion count dropping, the allowlist silences a path, a pull request that adds tests passes, and one that touches no tests passes.

## Licence

MIT, the same as the rest of this repository.
