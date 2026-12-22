**Ship Night 2026-12-21**: 6 releases shipped: v1.5.5, v1.5.6, v1.6.0, v2.0.0, v2.1.0, v2.1.1; 4 things went wrong.
09:29–15:55 UTC (6 h 26 min) · 38 PRs · 1 restart · Tirion $1.28

**Releases**
- `v1.5.5` shipped, 24 PRs (#52–#75), patch · PR #76 · 1 min
- `v1.5.6` shipped, 1 PR (#77), patch · PR #78 · 1 min
- `v1.6.0` shipped, 1 PR (#79), minor · PR #80 · 1 min
- `v2.0.0` shipped, 2 PRs (#81–#82), label patch → **major** (overruled) · PR #83 · 1 min
- `v2.1.0` shipped, 8 PRs (#84–#91), label patch → **minor** (overruled) · PR #92 · 1 min
- `v2.1.1` shipped, 2 PRs (#93–#94), patch · PR #95 · 55 min

**Risky**
- v2.0.0: PR #81 "fix: tidy query helpers" labelled fix, code says breaking: shipped major, not patch (overruled).
- v2.1.0: PR #91 "fix: fix `parsePath` return type (#293)" labelled fix, code says feature: shipped minor, not patch (overruled).

**What went wrong**
- Killed at 12:54 UTC (scheduled kill -9 of the crew (pull-the-plug)), between releases, after v2.0.0 shipped and before v2.1.0 started. Nothing was half-done. It was back 16 s later.
- v2.1.1 took 55 min (a typical release took 1 min). 2 GitHub requests timed out and had to be retried. Slowest steps: shipper.merge_tag_release 21 min, scout.plan 18 min, prover.verify 16 min.
- Heartbeat gaps: the log went quiet for up to 17 min (15:00–15:17 UTC, during v2.1.1); 5 gaps longer than the 10-minute heartbeat.
- 4 warnings in the log: 4× "ignoring merged PR #28, #51, #40, #43: its merge commit is no longer on main (history was rewritten)".

Releases: <https://github.com/Thirumurugan-12/ufo/releases> · Dashboard: `runs/6h-run-2026-12-21/report/dashboard.html`