# Task: write the README's "6-hour unattended run" section

Edit only README.md. Use only the facts below; do not invent, round up or add numbers.
The logs are in runs/6h-run-2026-12-21/ (night-shift.log, supervisor.log, feeder.log, morning-brief.md);
you may read them to check a fact. Do not run gh, git or any network command: every fact you need is here or in those files.

1. Replace the placeholder comment and the sentence under "## The 6-hour unattended run" with:
   - One sentence: the crew ran unattended under a supervisor from 2026-12-21 09:29:04Z (14:59 IST)
     to 15:55:30Z (21:25 IST), 6 h 26 min, against the fork Thirumurugan-12/ufo, with real GitHub,
     SonarQube Cloud and Tirion; the feeder merged the next replayed upstream change every hour.
   - A table of the 6 releases: release | why (Scout's evidence) | PR label said | release PR
     - v1.5.5: fix from #75 "fix(parseQuery): use object with null prototype" | fix | #76
     - v1.5.6: fix from #77 "fix(parseFilename): use optional chaining" | fix | #78
     - v1.6.0: feature from #79 "feat: add filterQuery utility" | feat | #80
     - v2.0.0: breaking from #81 "fix: tidy query helpers" (planted by the feeder; removes
       encodeQueryItem, adds encodeQueryEntry) | fix: overruled by API evidence | #83
     - v2.1.0: feature from #91 "fix: fix parsePath return type" (adds an export) | fix: overruled | #92
     - v2.1.1: fix from #94 "fix(withBase, withoutBase): prevent false prefix matches" | fix | #95
   - Measured: 7 cycles (6 releases, 1 "nothing to release"); GitHub holds exactly 6 release PRs and
     6 draft releases from this run, no duplicates; 6 Tirion changelog runs, average 22.5 s,
     $1.28 in total by Tirion's estimate; 36 heartbeats.
   - The scheduled pull-the-plug: at 12:54:05Z the supervisor sent kill -9 (exit 137); it restarted
     the crew at 12:54:20Z (15 s later), which took over the stale lock and went on releasing.
   - "What went wrong", honestly, as a short list:
     - The kill landed between cycles, while the crew was idle, not mid-release. Kills mid-release
       (after merge, after tag) were tested in the dry run above.
     - The last cycle took 55 min (15:00Z to 15:55Z) instead of about 1.5 min: two GitHub calls timed
       out after 60 s (15:17Z, 15:40Z) and were retried; heartbeats, due every 10 min, had gaps of up
       to 17 min. The laptop was likely asleep or offline for part of that.
     - PR #51, a bogus v2.0.0 release PR from an aborted start at 09:11Z on history that was later
       rewound, is still merged on the fork; its draft release was deleted by hand. Two bugs caused it
       (rows 10 and 11 below).
2. Change "The dry run found nine bugs." to "The dry run and the start of the 6-hour run found eleven
   bugs." and add two rows to that table:
   - 10 | After the fork was rewound, merged release PRs from rewritten history could be adopted again |
     merged PRs whose merge commit is not on main are ignored | `906a2da` (sess_f8fb9c7bcd956bfa)
   - 11 | After the rewind the feeder reused old branch names, so nothing new merged, and Scout counted 49
     old PRs and planned a bogus v2.0.0 (PR #51) | Scout counts only PRs whose merge commit is in
     baseTag..main; feeder branches are namespaced per reset | `64661df` (sess_494195076b99968d)
3. Keep every other part of README.md unchanged. When done, say in two lines what you changed.
