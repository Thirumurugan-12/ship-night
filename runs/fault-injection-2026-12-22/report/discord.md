**Ship Night 2026-12-22**: 1 release shipped: v2.1.2; 3 things went wrong.
15:51–15:53 UTC (2 min) · 6 PRs · 1 restart · Tirion $0.20

**Releases**
- `v2.1.2` shipped, 6 PRs (#96–#101), patch · PR #102 · 2 min

**Risky**
- Labels and code agreed on every PR.

**What went wrong**
- Killed at 15:53 UTC (fault injection: SIGKILL after remote merge, before the ledger write), during v2.1.2 at shipper.merge_tag_release. It was back 3 s later.
- The plug script first printed FAIL (v2.1.2: release PRs 2, tags 1, releases 1) in transcript-plug-after-merge.txt: it counted stale PR #50 from rewritten history as a second release PR. After the fix it passes: PASS (release PRs 1, tags 1, releases 1) in transcript-plug-check.txt. kill -9 duplicated nothing.
- 1 warning in the log: "ignoring merged PR #50: its merge commit is no longer on main (history was rewritten)".

Releases: <https://github.com/Thirumurugan-12/ufo/releases> · Dashboard: `runs/fault-injection-2026-12-22/report/dashboard.html`