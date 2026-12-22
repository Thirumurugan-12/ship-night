#!/usr/bin/env bash
# Pull the plug: start the crew, kill -9 it, start it again, and prove with GitHub's own answers
# that the release has exactly one PR, one tag and one release.
#
#   scripts/pull-the-plug.sh                kill -9 after a random 20-120 s
#   scripts/pull-the-plug.sh 45             kill -9 after 45 s
#   scripts/pull-the-plug.sh --after merge  the crew SIGKILLs itself right after GitHub merged the
#                                           PR and before the ledger records it (deterministic);
#                                           also: branch_push, release_pr, tag, draft_release
#   scripts/pull-the-plug.sh --check        start and kill nothing: only re-run the GitHub count for
#                                           the ledger's latest release (re-verify after the fact)
#
# A release PR counts if it is open, or merged with its merge commit on the target's default
# branch (the crew's findUsablePr rule). A PR closed without merging, or merged into a history the
# default branch no longer has (e.g. before a feeder --reset), is listed as ignored, not counted.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi
: "${TARGET_REPO:?set TARGET_REPO in .env (see .env.example)}"

# Never wait on a git credential prompt: a kill test must not hang on a terminal.
export GIT_TERMINAL_PROMPT=0
# Fault injection is off unless this script turns it on for one run (overrides .env as well:
# npm start's --env-file never replaces a variable that is already set, even to "").
export SHIP_NIGHT_FAULT_INJECTION=0 SHIP_NIGHT_CRASH_AFTER=

log=runs/night-shift.log
out=runs/pull-the-plug.out
mkdir -p runs

fail() {
  echo "pull-the-plug: FAIL, $*"
  exit 1
}

after=""
delay=""
check_only=""
case "${1:-}" in
  --check) check_only=1 ;;
  --after)
    after="${2:-}"
    case "$after" in
      branch_push | release_pr | merge | tag | draft_release) ;;
      *) fail "--after needs one of branch_push, release_pr, merge, tag, draft_release (got '${after}')" ;;
    esac
    ;;
  "") delay=$((RANDOM % 101 + 20)) ;;
  *)
    [[ "$1" =~ ^[0-9]+$ ]] || fail "usage: $0 [seconds | --after <effect type> | --check]"
    delay="$1"
    ;;
esac

if [[ -n "$check_only" ]]; then
  echo "pull-the-plug: --check, nothing is started or killed; counting on GitHub only"
elif [[ -n "$after" ]]; then
  echo "pull-the-plug: npm start with SHIP_NIGHT_CRASH_AFTER=$after; it kills itself after the remote $after, before the ledger write"
  injected_status=0
  SHIP_NIGHT_FAULT_INJECTION=1 SHIP_NIGHT_CRASH_AFTER="$after" MAX_CYCLES=1 npm start >"$out" 2>&1 || injected_status=$?
  if ! grep -q "fault injection: SIGKILL after remote $after" "$out"; then
    echo "--- $out ---"
    tail -n 20 "$out" || true
    fail "the crash after '$after' did not fire (exit $injected_status): the effect may already be in the ledger or in state/crash-fired.json, or the cycle stopped before reaching it"
  fi
  echo "pull-the-plug: the crew died as planned (exit $injected_status); its lock is left behind in runs/.lock"
else
  # Job control gives the background `npm start` its own process group, so kill -9 reaches node too.
  set -m
  echo "pull-the-plug: npm start, then kill -9 after ${delay}s"
  MAX_CYCLES=1 npm start >"$out" 2>&1 &
  crew=$!
  sleep "$delay"
  if kill -0 "$crew" 2>/dev/null; then
    kill -9 -- "-$crew" 2>/dev/null || kill -9 "$crew"
    echo "pull-the-plug: kill -9 sent to the crew (pid $crew) at $(date -u '+%H:%M:%S') UTC"
  else
    echo "pull-the-plug: the crew had already finished before ${delay}s; nothing to kill"
  fi
  wait "$crew" 2>/dev/null || true
  set +m
fi

if [[ -z "$check_only" ]]; then
  echo
  echo "--- last log lines before the plug was pulled ---"
  tail -n 12 "$log" || true

  echo
  echo "pull-the-plug: npm start again (MAX_CYCLES=1, no fault injection), it resumes from the ledger and the Omega checkpoint"
  MAX_CYCLES=1 npm start

  echo
  echo "--- log after the restart ---"
  grep -E 'process started|took over|resumed|already done|cycle' "$log" | tail -n 12 || true
fi

read -r version status < <(node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('state/ledger.db');
const row = db.prepare('select version, status from releases where repo = ? order by created_at desc, rowid desc limit 1').get(process.argv[1]);
console.log(row ? row.version + ' ' + row.status : '');
" "$TARGET_REPO" 2>/dev/null) || true

if [[ -z "${version:-}" ]]; then
  fail "no release in the ledger (nothing was merged since the last tag?). Run npm run feeder first."
fi

tag="v$version"
base=$(gh api "repos/$TARGET_REPO" --jq .default_branch)
# One line per PR with this head: number, state (OPEN, CLOSED or MERGED), mergedAt, merge commit.
pr_rows=$(gh pr list --repo "$TARGET_REPO" --head "release/$tag" --state all --limit 100 \
  --json number,state,mergedAt,mergeCommit \
  --jq '.[] | "\(.number) \(.state) \(.mergedAt // "-") \(.mergeCommit.oid // "-")"')
prs=0
ignored=""
while read -r number state merged_at merge_sha; do
  [[ -n "${number:-}" ]] || continue
  case "$state" in
    OPEN) prs=$((prs + 1)) ;;
    MERGED)
      on_base=""
      if [[ "$merge_sha" != "-" ]]; then
        compare=$(gh api "repos/$TARGET_REPO/compare/$merge_sha...$base" --jq .status) ||
          fail "could not compare PR #$number's merge commit $merge_sha with $base"
        [[ "$compare" == "ahead" || "$compare" == "identical" ]] && on_base=1
      fi
      if [[ -n "$on_base" ]]; then
        prs=$((prs + 1))
      else
        ignored+="ignored PR #$number: merged ${merged_at%%T*}, its merge commit is no longer on $base (history was rewritten before this run)"$'\n'
      fi
      ;;
    *) ignored+="ignored PR #$number: closed without merging"$'\n' ;;
  esac
done <<<"$pr_rows"
tags=$(gh api "repos/$TARGET_REPO/git/matching-refs/tags/$tag" --jq "[.[] | select(.ref == \"refs/tags/$tag\")] | length")
releases=$(gh api --paginate "repos/$TARGET_REPO/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\") | .id" | wc -l | tr -d ' ')

echo
echo "--- $TARGET_REPO $tag ($status) ---"
printf '%-16s %s\n' "release PRs" "$prs" "tags" "$tags" "releases" "$releases"
printf '%s' "$ignored"

expected=1
[[ "$status" == "shipped" ]] || expected=0
if [[ "$prs" == 1 && "$tags" == "$expected" && "$releases" == "$expected" ]]; then
  echo "pull-the-plug: PASS, one of each${after:+ after a SIGKILL right after the remote $after}. kill -9 did not duplicate anything."
else
  fail "unexpected counts (status $status): see $log"
fi
