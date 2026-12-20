#!/usr/bin/env bash
# Pull the plug: start the crew, kill -9 it at a random moment, start it again, and prove with
# GitHub's own answers that the release has exactly one PR, one tag and one release.
#
#   scripts/pull-the-plug.sh        kill after a random 20-120 s
#   scripts/pull-the-plug.sh 45     kill after 45 s
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi
: "${TARGET_REPO:?set TARGET_REPO in .env (see .env.example)}"

delay="${1:-$((RANDOM % 101 + 20))}"
log=runs/night-shift.log
mkdir -p runs

# Job control gives the background `npm start` its own process group, so kill -9 reaches node too.
set -m
echo "pull-the-plug: npm start, then kill -9 after ${delay}s"
MAX_CYCLES=1 npm start >runs/pull-the-plug.out 2>&1 &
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

echo
echo "--- last log lines before the plug was pulled ---"
tail -n 12 "$log" || true

echo
echo "pull-the-plug: npm start again (MAX_CYCLES=1), it resumes from the ledger and the Omega checkpoint"
MAX_CYCLES=1 npm start

echo
echo "--- log after the restart ---"
grep -E 'process started|resumed|already done|cycle' "$log" | tail -n 12 || true

read -r version status < <(node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('state/ledger.db');
const row = db.prepare('select version, status from releases where repo = ? order by created_at desc, rowid desc limit 1').get(process.argv[1]);
console.log(row ? row.version + ' ' + row.status : '');
" "$TARGET_REPO" 2>/dev/null) || true

if [[ -z "${version:-}" ]]; then
  echo "pull-the-plug: no release in the ledger (nothing was merged since the last tag?). Run npm run feeder first."
  exit 1
fi

tag="v$version"
prs=$(gh pr list --repo "$TARGET_REPO" --head "release/$tag" --state all --json number --jq 'length')
tags=$(gh api "repos/$TARGET_REPO/git/matching-refs/tags/$tag" --jq "[.[] | select(.ref == \"refs/tags/$tag\")] | length")
releases=$(gh api --paginate "repos/$TARGET_REPO/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\") | .id" | wc -l | tr -d ' ')

echo
echo "--- $TARGET_REPO $tag ($status) ---"
printf '%-16s %s\n' "release PRs" "$prs" "tags" "$tags" "releases" "$releases"

expected=1
[[ "$status" == "shipped" ]] || expected=0
if [[ "$prs" == 1 && "$tags" == "$expected" && "$releases" == "$expected" ]]; then
  echo "pull-the-plug: OK, one of each. kill -9 did not duplicate anything."
else
  echo "pull-the-plug: UNEXPECTED counts (status $status): see $log"
  exit 1
fi
