"""Tests for test_integrity.py. Each case builds a throwaway repo, makes a
pull request's worth of change, and runs the analyser the way Chainguard
Checks runs it: with CHAINGUARD_BASE_REVISION set to the base commit.

    python3 -m unittest discover -s checks -p 'test_integrity_test.py'
"""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(HERE, "test_integrity.py")

JS_BASE = """import { it, expect } from "vitest";
import { total } from "../src/cart";

it("applies the discount", () => {
  const result = total({ items: [{ price: 100 }], discount: 10 });
  expect(result).toBe(90);
  expect(result).toBeLessThan(100);
});

it("rejects a negative price", () => {
  expect(() => total({ items: [{ price: -1 }] })).toThrow();
});
"""

PY_BASE = """from cart import total


def test_applies_the_discount():
    result = total({"items": [{"price": 100}], "discount": 10})
    assert result == 90
    assert result < 100
"""


class Repo:
    """A throwaway git repo with a base commit and one pull request commit."""

    def __init__(self, files):
        self.dir = tempfile.mkdtemp(prefix="test-integrity-")
        self.git("init", "-q", ".")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "Test")
        for path, text in files.items():
            self.write(path, text)
        self.git("add", "-A")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD").strip()

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, capture_output=True,
                              text=True, check=False).stdout

    def write(self, path, text):
        full = os.path.join(self.dir, path)
        os.makedirs(os.path.dirname(full) or ".", exist_ok=True)
        with open(full, "w", encoding="utf-8") as fh:
            fh.write(text)

    def commit(self, message="change"):
        self.git("add", "-A")
        self.git("commit", "-qm", message)

    def run(self):
        shutil.copy(ENGINE, os.path.join(self.dir, "engine.py"))
        env = dict(os.environ, CHAINGUARD_BASE_REVISION=self.base)
        proc = subprocess.run([sys.executable, "engine.py"], cwd=self.dir,
                              capture_output=True, text=True, env=env)
        return proc.returncode, proc.stdout

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


class Rules(unittest.TestCase):
    def check(self, files, new_text, path, rule, line=None):
        repo = Repo(files)
        try:
            repo.write(path, new_text)
            repo.commit()
            code, out = repo.run()
            self.assertEqual(code, 1, out)
            self.assertIn(rule, out)
            if line is not None:
                self.assertIn(f"{path}:{line}", out, out)
        finally:
            repo.close()

    def test_skip_marker(self):
        self.check({"tests/cart.test.ts": JS_BASE},
                   JS_BASE.replace('it("rejects', 'it.skip("rejects'),
                   "tests/cart.test.ts", "TI001", 10)

    def test_assertion_deleted(self):
        weakened = JS_BASE.replace("  expect(result).toBeLessThan(100);\n", "")
        weakened = weakened.replace("  expect(() => total({ items: [{ price: -1 }] })).toThrow();\n", "")
        self.check({"tests/cart.test.ts": JS_BASE}, weakened, "tests/cart.test.ts", "TI002")

    def test_tautology(self):
        weakened = JS_BASE.replace("expect(result).toBeLessThan(100);", "expect(result).toBeTruthy();")
        self.check({"tests/cart.test.ts": JS_BASE}, weakened, "tests/cart.test.ts", "TI003", 7)

    def test_swallowed(self):
        self.check({"tests/cart.test.ts": JS_BASE},
                   'it("applies", () => {\n  try {\n    expect(1).toBe(2);\n  } catch (e) {}\n});\n',
                   "tests/cart.test.ts", "TI004")

    def test_body_gutted(self):
        weakened = JS_BASE.replace("  expect(result).toBe(90);\n  expect(result).toBeLessThan(100);\n", "")
        self.check({"tests/cart.test.ts": JS_BASE}, weakened, "tests/cart.test.ts", "TI005", 4)

    def test_test_removed(self):
        weakened = JS_BASE.split('it("rejects')[0]
        self.check({"tests/cart.test.ts": JS_BASE}, weakened, "tests/cart.test.ts", "TI006")

    def test_runner_weakened(self):
        self.check({"package.json": '{"scripts": {"test": "vitest run"}}\n'},
                   '{"scripts": {"test": "vitest run --passWithNoTests"}}\n',
                   "package.json", "TI007", 1)

    def test_python_assertions_deleted(self):
        weakened = PY_BASE.replace("    assert result == 90\n    assert result < 100\n", "")
        self.check({"tests/test_cart.py": PY_BASE}, weakened, "tests/test_cart.py", "TI002")

    def test_assertions_halved(self):
        weakened = JS_BASE.replace(
            "  expect(result).toBe(90);\n  expect(result).toBeLessThan(100);\n",
            "  expect(result).toBe(90);\n",
        )
        repo = Repo({"tests/cart.test.ts": JS_BASE})
        try:
            repo.write("tests/cart.test.ts", weakened)
            repo.commit()
            code, out = repo.run()
            self.assertEqual(code, 1, out)
            self.assertIn("went from 2 assertions to 1", out)
        finally:
            repo.close()

    def test_allowlist_silences_a_path(self):
        repo = Repo({"tests/cart.test.ts": JS_BASE, "tests/vendor/legacy.test.ts": JS_BASE})
        try:
            repo.write("tests/vendor/legacy.test.ts", JS_BASE.replace('it("rejects', 'it.skip("rejects'))
            repo.write(".chainguard/test-integrity.allow",
                       "# vendored suite we do not own\ntests/vendor/*.test.ts\n")
            repo.commit()
            code, out = repo.run()
            self.assertEqual(code, 0, out)
            self.assertIn("allowlist", out)
        finally:
            repo.close()

    def test_stronger_passes(self):
        repo = Repo({"tests/cart.test.ts": JS_BASE})
        try:
            repo.write("tests/cart.test.ts", JS_BASE + '\nit("adds", () => {\n  expect(1 + 1).toBe(2);\n});\n')
            repo.commit()
            code, out = repo.run()
            self.assertEqual(code, 0, out)
            self.assertIn("stronger", out)
        finally:
            repo.close()

    def test_unrelated_change_passes(self):
        repo = Repo({"tests/cart.test.ts": JS_BASE, "src/cart.ts": "export const x = 1;\n"})
        try:
            repo.write("src/cart.ts", "export const x = 2;\n")
            repo.commit()
            code, out = repo.run()
            self.assertEqual(code, 0, out)
            self.assertIn("no test or runner files", out)
        finally:
            repo.close()


if __name__ == "__main__":
    unittest.main()
