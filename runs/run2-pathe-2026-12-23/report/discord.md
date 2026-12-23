**Ship Night 2026-12-23**: 8 releases shipped: v1.1.3, v2.0.0, v3.0.0, v4.0.0, v4.1.0, v4.1.1, v4.1.2, v4.1.3; 1 thing went wrong.
09:25–11:13 UTC (1 h 48 min) · 24 PRs · 4 restarts · Tirion $0.76

**Releases**
- `v1.1.3` shipped, 10 PRs (#1–#10), patch · PR #13 · 10 min
- `v2.0.0` shipped, 2 PRs (#14–#15), label minor → **major** (overruled) · PR #17 · 1 min
- `v3.0.0` shipped, 1 PR (#18), major · PR #19 · 1 min
- `v4.0.0` shipped, 2 PRs (#20–#21), major · PR #22 · 1 min
- `v4.1.0` shipped, 1 PR (#23), minor · PR #24 · 1 min
- `v4.1.1` shipped, 3 PRs (#25–#27), patch · PR #28 · 1 min
- `v4.1.2` shipped, 1 PR (#29), patch · PR #30 · 1 min
- `v4.1.3` shipped, 4 PRs (#31–#34), patch · PR #35 · 1 min

**Risky**
- v2.0.0: PR #15 "feat: add `posix` and `win32` exports to match `node:path` (#193)" labelled feature, code says breaking: shipped major, not minor (overruled).

**What went wrong**
- Killed 4 times, 4 during a release (v1.1.3, v3.0.0, v4.0.0): 1× manual kill -9 of the crew by the operator: prover.verify for v1.1.3 sat 5 min with no network or child process; 1× manual kill -9 of the crew by the operator: the stall was an operator config error (run 2's .env still had SONAR_TARGET_PROJECT_KEY=Thirumurugan-12_ufo, so Prover waited for ufo's PR #13 and correctly refused to proceed…

Releases: <https://github.com/Thirumurugan-12/pathe/releases> · Dashboard: `runs/run2-pathe-2026-12-23/report/dashboard.html`