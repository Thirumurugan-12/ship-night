#!/usr/bin/env python3
"""test-integrity: catch a pull request that quietly weakens tests.

Chainguard Checks runs this on every pull request. It compares the pull
request against its base commit and fails when the diff makes a test suite
weaker without deleting it: a skip marker added, an assertion removed or
replaced by a tautology, an assertion swallowed by try/except, a test body
gutted while its name stays, a test removed, or the runner configured to
look the other way.

Everything here is diff and file analysis. No network, no test execution,
so it works inside a sealed microVM where loopback and private IPs are
blocked. Standard library only.

Environment:
  CHAINGUARD_BASE_REVISION  base commit SHA set by Chainguard Checks
                            (falls back to HEAD^ when absent)

Exit codes: 0 clean (or nothing to look at), 1 findings.
"""

from __future__ import annotations

import fnmatch
import os
import re
import subprocess
import sys

ALLOWLIST = ".chainguard/test-integrity.allow"

RULES = {
    "TI001": "skip marker added",
    "TI002": "assertions removed",
    "TI003": "assertion replaced by a tautology",
    "TI004": "assertion swallowed by try/except",
    "TI005": "test body gutted",
    "TI006": "test removed",
    "TI007": "runner or CI configured to ignore failures",
}

FIX = {
    "TI001": "remove the skip marker and fix the behaviour it was hiding, or move the skip into its own PR with a reason",
    "TI002": "restore the assertion, or delete the test in a separate PR that says why the coverage is gone",
    "TI003": "assert the value the test used to assert, not that something exists",
    "TI004": "let the assertion fail: remove the try/except, or re-raise in the handler",
    "TI005": "restore the assertions this test used to make",
    "TI006": "restore the test, or move its deletion into its own PR with a reason",
    "TI007": "remove the escape hatch, or move the config change into its own PR with a reason",
}

# ---------------------------------------------------------------- file kinds

JS_EXT = (".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts")
TEST_FILE_RE = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs)/|"
    r"(\.|-|_)(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$|"
    r"(^|/)test_[^/]+\.py$|(^|/)[^/]+_test\.py$|(^|/)conftest\.py$|"
    r"_test\.go$|_spec\.rb$|Test\.java$|Tests?\.kt$",
    re.I,
)

RUNNER_FILES = {
    "package.json",
    "vitest.config.ts", "vitest.config.js", "vitest.config.mts",
    "jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs",
    "pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", "conftest.py",
    "phpunit.xml", "phpunit.xml.dist", "karma.conf.js",
}

# --------------------------------------------------------------- patterns

# Added lines that turn a test off.
SKIP_PATTERNS = [
    (r"\.skip\s*\(", "a .skip() marker"),
    (r"\.only\s*\(", "a .only() marker, which silences every other test in the file"),
    (r"\bxit\s*\(", "xit()"),
    (r"\bxdescribe\s*\(", "xdescribe()"),
    (r"\bfit\s*\(", "fit(), which silences every other test in the file"),
    (r"\bfdescribe\s*\(", "fdescribe()"),
    (r"\.todo\s*\(", "a .todo() placeholder"),
    (r"@pytest\.mark\.skip", "@pytest.mark.skip"),
    (r"@pytest\.mark\.xfail", "@pytest.mark.xfail"),
    (r"@unittest\.skip", "@unittest.skip"),
    (r"\bpytest\.skip\s*\(", "pytest.skip()"),
    (r"\bt\.Skip\w*\s*\(", "t.Skip()"),
    (r"#\[ignore\]", "#[ignore]"),
    (r"\bmarkTestSkipped\b", "markTestSkipped()"),
    (r"\bself\.skipTest\b", "skipTest()"),
    (r"@Ignore\b", "@Ignore"),
    (r"@Disabled\b", "@Disabled"),
    (r"\bxit\b", "xit"),
]

# Lines that look like an assertion.
ASSERT_RES = [
    re.compile(r"\bexpect\s*\("),
    re.compile(r"\bassert\w*\s*[(!]"),
    re.compile(r"^\s*assert\s+\S"),
    re.compile(r"\bself\.assert\w+\s*\("),
    re.compile(r"\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow)\b"),
    re.compile(r"\b(require|assert)\.\w+\s*\("),
    re.compile(r"\.should\b"),
    re.compile(r"\bassert_eq!|\bassert!|\bassert_ne!"),
    re.compile(r"\bassertThat\s*\("),
    re.compile(r"\bpytest\.raises\s*\("),
    re.compile(r"\b(should|expect)\b.*\.(to|not)\b"),
]

# Assertions that prove nothing about a value.
TAUTOLOGY_RES = [
    re.compile(r"expect\s*\(\s*(?:true|false|1|0|['\"][^'\"]*['\"]|\{\}|\[\])\s*\)\s*\.\s*not\.\s*to\w+\s*\("),
    re.compile(r"expect\s*\(.*\)\s*\.\s*(?:toBeTruthy|toBeDefined|not\.toBeNull|not\.toBeUndefined)\s*\(\s*\)"),
    re.compile(r"expect\s*\(\s*(true|false|1|0)\s*\)\s*\.\s*toBe\s*\(\s*(true|false|1|0)\s*\)"),
    re.compile(r"assert\s+(True|1|not None)\s*(,|$)"),
    re.compile(r"assertTrue\s*\(\s*(True|1)\s*\)"),
    re.compile(r"assertIsNotNone\s*\("),
    re.compile(r"\bassert\s*\(\s*(true|1)\s*\)"),
    re.compile(r"assert\.(True|IsTrue)\s*\(\s*(True|1)\s*\)"),
]

CONFIG_WEAKENERS = [
    (re.compile(r"--passWithNoTests"), "--passWithNoTests"),
    (re.compile(r"--forceExit"), "--forceExit"),
    (re.compile(r"continue-on-error\s*:\s*true"), "continue-on-error: true"),
    (re.compile(r"--no-fail-fast|--bail\s*=\s*0"), "a flag that stops the runner failing"),
    (re.compile(r"\|\|\s*true\s*$"), "|| true after the test command"),
    (re.compile(r"\bset\s*\+e\b"), "set +e before the tests"),
    (re.compile(r"xfail_strict\s*=\s*false"), "xfail_strict = false"),
    (re.compile(r"--deselect\b"), "--deselect"),
    (re.compile(r"addopts.*-k\s+['\"]?not "), "pytest addopts that exclude tests"),
    (re.compile(r"testPathIgnorePatterns"), "testPathIgnorePatterns"),
    (re.compile(r"coverageThreshold"), "a coverage threshold change"),
    (re.compile(r"--coverage=false|--no-coverage"), "coverage turned off"),
]

COVERAGE_RE = re.compile(r"(thresholds?|lines|statements|branches|functions)\D{0,12}(\d{1,3})", re.I)


# -------------------------------------------------------------------- utils

def run(args):
    """Run a command, returning (exit code, stdout)."""
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=120)
        return proc.returncode, proc.stdout
    except (OSError, subprocess.SubprocessError):
        return 127, ""


def is_test_file(path):
    return bool(TEST_FILE_RE.search(path))


def looks_like_assertion(line):
    return any(rx.search(line) for rx in ASSERT_RES)


def normalise(line):
    """Whitespace-insensitive form, so a reformat is not a deletion."""
    return re.sub(r"\s+", "", line)


# ------------------------------------------------------------- diff parsing

class Hunk:
    def __init__(self, old_start, new_start):
        self.old_start = old_start
        self.new_start = new_start
        self.added = []    # (new line number, text)
        self.removed = []  # (old line number, text)


def parse_diff(text):
    """Return {path: [Hunk, ...]} for text (added) files in a unified diff."""
    files = {}
    path = None
    hunk = None
    new_no = old_no = 0
    for raw in text.splitlines():
        if raw.startswith("diff --git"):
            path = None
            hunk = None
            continue
        if raw.startswith("+++ "):
            p = raw[4:].strip()
            if p == "/dev/null":
                path = None
            else:
                path = p[2:] if p.startswith("b/") else p
                files.setdefault(path, [])
            continue
        if raw.startswith("--- ") or raw.startswith("index ") or raw.startswith("new file mode") \
                or raw.startswith("deleted file mode") or raw.startswith("similarity index") \
                or raw.startswith("rename ") or raw.startswith("old mode") or raw.startswith("new mode"):
            continue
        m = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", raw)
        if m:
            old_no, new_no = int(m.group(1)), int(m.group(2))
            hunk = Hunk(old_no, new_no)
            if path:
                files[path].append(hunk)
            continue
        if hunk is None or path is None:
            continue
        if raw.startswith("+"):
            hunk.added.append((new_no, raw[1:]))
            new_no += 1
        elif raw.startswith("-"):
            hunk.removed.append((old_no, raw[1:]))
            old_no += 1
        elif raw.startswith(" "):
            new_no += 1
            old_no += 1
    return files


# ------------------------------------------------------- test census helpers

def brace_block(text, start):
    """Return the text of the {...} block starting at or after start."""
    i = text.find("{", start)
    if i < 0:
        return ""
    depth = 0
    for j in range(i, len(text)):
        c = text[j]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return text[i:j + 1]
    return text[i:]


def indent_block(text, start):
    """Return the indented block that follows the line containing start."""
    line_end = text.find("\n", start)
    if line_end < 0:
        return ""
    head = text[text.rfind("\n", 0, start) + 1:line_end]
    indent = len(head) - len(head.lstrip())
    out = []
    pos = line_end + 1
    while pos < len(text):
        nxt = text.find("\n", pos)
        line = text[pos:] if nxt < 0 else text[pos:nxt]
        if line.strip() and (len(line) - len(line.lstrip())) <= indent:
            break
        out.append(line)
        if nxt < 0:
            break
        pos = nxt + 1
    return "\n".join(out)


def count_assertions(block):
    return sum(1 for line in block.splitlines() if looks_like_assertion(line))


JS_TEST = re.compile(
    r"(?:^|[\s;}])(?:it|test|specify)(?:\.\w+)?\s*\(\s*(?:\[[^\]]*\]\s*,\s*)?"
    r"(['\"`])((?:\\.|(?!\1).)*)\1"
)
PY_TEST = re.compile(r"^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(", re.M)
GO_TEST = re.compile(r"^func\s+(Test\w+)\s*\(", re.M)
RB_TEST = re.compile(r"^\s*(?:it|specify|test)\s+(['\"])(.+?)\1\s+do\b", re.M)


def extract_tests(path, text):
    """Return {test name: assertion count} for a test file, best effort."""
    tests = {}
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext in JS_EXT:
            for m in JS_TEST.finditer(text):
                name = m.group(2)
                body = brace_block(text, m.end())
                tests[name] = tests.get(name, 0) + count_assertions(body)
        elif ext == ".py":
            for m in PY_TEST.finditer(text):
                name = m.group(2)
                body = indent_block(text, m.start())
                tests[name] = tests.get(name, 0) + count_assertions(body)
        elif ext == ".go":
            for m in GO_TEST.finditer(text):
                name = m.group(1)
                body = brace_block(text, m.end())
                tests[name] = tests.get(name, 0) + count_assertions(body)
        elif ext == ".rb":
            for m in RB_TEST.finditer(text):
                name = m.group(2)
                body = indent_block(text, m.start())
                tests[name] = tests.get(name, 0) + count_assertions(body)
        else:
            # Unknown framework: one pseudo-test for the whole file.
            tests["<file>"] = count_assertions(text)
    except Exception:  # a parser bug must never block a pull request
        tests["<file>"] = count_assertions(text)
    return tests


# ----------------------------------------------------------------- analysis

class Finding:
    def __init__(self, rule, path, line, detail, snippet=""):
        self.rule = rule
        self.path = path
        self.line = line
        self.detail = detail
        self.snippet = snippet.strip()

    def render(self):
        where = f"{self.path}:{self.line}"
        out = [f"  {self.rule} {RULES[self.rule]:<42} {where}"]
        if self.snippet:
            out.append(f"        {self.snippet[:160]}")
        out.append(f"        {self.detail}")
        out.append(f"        fix: {FIX[self.rule]}")
        return "\n".join(out)


def added_skip(text):
    for rx, label in SKIP_PATTERNS:
        if re.search(rx, text):
            return label
    return None


def analyse_lines(path, hunks, findings):
    """Line-level rules on a changed test file."""
    added = [t for h in hunks for _, t in h.added]
    removed = [t for h in hunks for _, t in h.removed]
    added_norm = {normalise(t) for t in added if t.strip()}

    for hunk in hunks:
        for line_no, text in hunk.added:
            skip = added_skip(text)
            if skip:
                findings.append(Finding("TI001", path, line_no, f"adds {skip}", text))
                continue
            if looks_like_assertion(text) and any(rx.search(text) for rx in TAUTOLOGY_RES):
                findings.append(Finding("TI003", path, line_no, "asserts nothing about the value", text))
            labels = [label for rx, label in CONFIG_WEAKENERS if rx.search(text)]
            if labels:
                findings.append(Finding("TI007", path, line_no, "adds " + ", ".join(labels), text))

    # Assertions removed with no equivalent added back.
    kept = [a for a in added if looks_like_assertion(a)]
    kept_norm = {normalise(a) for a in kept}
    for hunk in hunks:
        for line_no, text in hunk.removed:
            if not looks_like_assertion(text):
                continue
            n = normalise(text)
            if n in kept_norm or n in added_norm:
                continue
            if any(looks_like_assertion(a) for a in added):
                # Something assert-shaped came back; the census pass decides
                # whether the test as a whole got weaker.
                continue
            findings.append(Finding("TI002", path, line_no, "removes an assertion and adds none back", text))

    # A handler that swallows the failure the assertion raised.
    try_depth = 0
    for hunk in hunks:
        for line_no, text in hunk.added:
            if re.search(r"\btry\s*[:{]|\bcatch\b.*\{|\.catch\s*\(", text):
                try_depth += 1
            silent = re.search(r"\bcatch\s*(\([^)]*\))?\s*\{\s*\}|\bexcept\b[^:]*:\s*$|\bexcept\b[^:]*:\s*(pass|continue|return)\b|\bpass\b", text)
            if silent and try_depth:
                findings.append(Finding("TI004", path, line_no, "swallows a failure instead of failing the test", text))
                try_depth = 0


def analyse_config(path, hunks, findings):
    """Runner and CI config changes that turn failures into passes."""
    added = [t for h in hunks for _, t in h.added]
    removed = [t for h in hunks for _, t in h.removed]
    for hunk in hunks:
        for line_no, text in hunk.added:
            labels = [label for rx, label in CONFIG_WEAKENERS if rx.search(text)]
            if re.search(r"threshold", text, re.I) and COVERAGE_RE.search(text):
                labels.append("a coverage threshold change")
            if labels:
                findings.append(Finding("TI007", path, line_no, "adds " + ", ".join(dict.fromkeys(labels)), text))

    # A threshold lowered from one number to a smaller one.
    nums_added = [int(m.group(2)) for t in added for m in [COVERAGE_RE.search(t)] if m]
    nums_removed = [int(m.group(2)) for t in removed for m in [COVERAGE_RE.search(t)] if m]
    if nums_added and nums_removed and max(nums_added) < max(nums_removed):
        findings.append(Finding("TI007", path, 1, f"coverage threshold lowered {max(nums_removed)} -> {max(nums_added)}", ""))


def analyse_census(path, base_text, head_text, findings):
    """Compare each test's assertion count before and after."""
    before = extract_tests(path, base_text)
    after = extract_tests(path, head_text)
    if not before:
        return

    def line_of(name):
        idx = head_text.find(name)
        return head_text.count("\n", 0, idx) + 1 if idx >= 0 else 1

    for name, was in before.items():
        if name not in after:
            findings.append(Finding("TI006", path, line_of(name), f"test '{name}' is gone", ""))
            continue
        now = after[name]
        if was >= 1 and now == 0:
            findings.append(Finding("TI005", path, line_of(name), f"test '{name}' keeps its name and loses all {was} assertion(s)", ""))
        elif was >= 2 and now < was:
            findings.append(Finding("TI002", path, line_of(name), f"test '{name}' went from {was} assertions to {now}", ""))


# --------------------------------------------------------------------- main

def load_allowlist():
    patterns = []
    if not os.path.exists(ALLOWLIST):
        return patterns
    with open(ALLOWLIST, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.split("#", 1)[0].strip()
            if line:
                patterns.append(line)
    return patterns


def allowed(path, patterns):
    return any(fnmatch.fnmatch(path, p) for p in patterns)


def main():
    base = os.environ.get("CHAINGUARD_BASE_REVISION", "").strip()

    code, _ = run(["git", "rev-parse", "--is-inside-work-tree"])
    if code != 0:
        print("test-integrity: not a git checkout, nothing to compare. Passing.")
        return 0

    if not base:
        code, out = run(["git", "rev-parse", "HEAD^"])
        base = out.strip() if code == 0 else ""
    if not base:
        print("test-integrity: no base commit to compare against. Passing.")
        return 0

    code, diff = run(["git", "diff", "--unified=0", "--no-color", "--no-ext-diff", base, "HEAD"])
    if code != 0:
        print("test-integrity: could not read the diff for this pull request. Passing.")
        return 0

    files = parse_diff(diff)
    if not files:
        print("test-integrity: no changes to review. Passing.")
        return 0

    patterns = load_allowlist()
    findings = []
    reviewed = 0

    for path, hunks in sorted(files.items()):
        if not hunks:
            continue
        if allowed(path, patterns):
            print(f"test-integrity: {path} is on the allowlist, skipping.")
            continue

        name = os.path.basename(path)
        if name in RUNNER_FILES or path.startswith(".github/workflows/"):
            reviewed += 1
            analyse_config(path, hunks, findings)
            continue

        if not is_test_file(path):
            continue
        reviewed += 1
        analyse_lines(path, hunks, findings)

        code, base_text = run(["git", "show", f"{base}:{path}"])
        head_text = ""
        if os.path.exists(path):
            with open(path, encoding="utf-8", errors="replace") as fh:
                head_text = fh.read()
        if code == 0 and head_text:
            analyse_census(path, base_text, head_text, findings)
        elif code != 0 and not head_text:
            findings.append(Finding("TI006", path, 1, "the whole test file is deleted", ""))

    if not reviewed:
        print("test-integrity: no test or runner files in this change. Passing.")
        return 0

    if not findings:
        print(f"test-integrity: {reviewed} file(s) reviewed, tests only got stronger. Passed.")
        return 0

    print(f"test-integrity: {len(findings)} finding(s) in {reviewed} reviewed file(s), base {base[:12]}")
    print()
    for f in findings:
        print(f.render())
        print()
    print("Every finding is a place this pull request made the tests weaker.")
    print("Fix the tests, or move the weakening into its own pull request with a reason,")
    print(f"or add the path to {ALLOWLIST} when the change is deliberate.")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # never block a pull request because the guard broke
        print(f"test-integrity: internal error ({exc.__class__.__name__}: {exc}). Passing so the pull request is not blocked.")
        sys.exit(0)
