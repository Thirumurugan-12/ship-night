**Ship Night 2026-12-20**: 5 releases shipped: v1.6.0, v2.0.0, v2.1.0, v2.1.1, v2.1.2; 7 things went wrong.
12:18–16:28 UTC (4 h 10 min) · 45 PRs · 17 restarts · Tirion $1.37

**Releases**
- `v2.0.0` (unfinished), `v1.6.0`, `v2.0.0`, `v2.1.0`, `v2.1.1`, `v2.1.2`

**Risky**
- v2.0.0: PR #30 "fix: tidy query helpers" labelled fix, code says breaking: shipped major, not patch (overruled).
- v2.1.0: PR #39 "fix: fix `parsePath` return type (#293)" labelled fix, code says feature: shipped minor, not patch (overruled).
- v2.0.0: PR #26 "fix(parseFilename): use optional chaining to access `opts.strict` (#284)" labelled fix, code says breaking: shipped major, not minor (overruled).

**What went wrong**
- Killed 6 times, 6 during a release (v1.6.0, v2.1.0, v2.1.1, v2.1.2): 4× the process stopped logging without a clean stop; 2× fault injection: SIGKILL. Back within 1 min each time.
- v1.6.0 was refused: tests fail (`COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm vitest run`, exit 1) and SonarQube report…
- v1.6.0 took 2 h 47 min (a typical release took 2 min). Slowest steps: prover.verify 2 h 45 min, drafter.changelog 29 s, scout.plan 8 s.
- v2.1.0 took 21 min (a typical release took 2 min). Slowest steps: prover.verify 20 min, drafter.changelog 29 s, shipper.merge_tag_release 13 s.
- Heartbeat gaps: the log went quiet for up to 42 min (14:39–15:21 UTC, during v1.6.0); 6 gaps longer than the 10-minute heartbeat.
- v2.0.0 (PR #7) was started 2 times and never finished.
- 2 warnings in the log: "FAULT INJECTION ACTIVE (SHIP_NIGHT_FAULT_INJECTION=1): SIGKILL after the remote merge, before the ledger write, once per release (see state/crash-fired.json). For crash tests …

Releases: <https://github.com/Thirumurugan-12/ufo/releases> · Dashboard: `runs/dry-run-2026-12-20/report/dashboard.html`