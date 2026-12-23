#!/usr/bin/env bash
# Run 2 supervisor: keeps the crew running until END_EPOCH, restarting it if it dies (like systemd Restart=always).
# Two scheduled pull-the-plugs, each aimed mid-release rather than at an idle crew:
#   kill A: SIGKILL while Tirion is writing the changelog (step 3 of 8) of the 3rd release attempt
#   kill B: SIGKILL while Prover waits for the SonarQube gate (step 6 of 8) of the 6th release attempt
R=/Users/thiru/.ship-night/run2
APP=/Users/thiru/Documents/college/nightshift/ship-night
cd "$R" || exit 1
source ~/.ship-night/gitcred.sh; export GIT_TERMINAL_PROMPT=0
END_EPOCH=${END_EPOCH:?}
LOG="$R/runs/night-shift.log"; SUP="$R/runs/supervisor.log"
mkdir -p "$R/runs"; touch "$LOG"; echo $$ > "$R/supervisor.pid"

killer() { # $1 label, $2 step regex, $3 which occurrence, $4 delay seconds
  local seen=0
  tail -n 0 -F "$LOG" 2>/dev/null | while IFS= read -r line; do
    if [[ "$line" =~ $2 ]]; then
      seen=$((seen+1))
      if [ "$seen" -eq "$3" ]; then
        sleep "$4"
        pid=$(cat "$R/crew.pid" 2>/dev/null)
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
          echo "$(date -u +%FT%TZ) scheduled kill -9 of the crew ($1), pid $pid, after: ${line:20:90}" >> "$SUP"
          kill -9 "$pid"
        fi
        pkill -P $$ tail 2>/dev/null; break
      fi
    fi
  done
}
killer "pull-the-plug A: during Tirion's changelog" 'drafter\.changelog  3 of 8 started' 3 8 &
killer "pull-the-plug B: during the SonarQube gate wait" 'prover\.verify  6 of 8 started' 6 5 &

while :; do
  left=$(( END_EPOCH - $(date +%s) )); [ "$left" -le 60 ] && break
  export RUN_HOURS=$(python3 -c "print(round($left/3600,3))")
  echo "$(date -u +%FT%TZ) supervisor: starting crew, RUN_HOURS=$RUN_HOURS" >> "$SUP"
  node --env-file-if-exists=.env "$APP/dist/index.js" & echo $! > "$R/crew.pid"; wait $!; code=$?
  echo "$(date -u +%FT%TZ) supervisor: crew exited with code $code" >> "$SUP"
  [ "$code" -eq 0 ] && break
  sleep 15
done
echo "$(date -u +%FT%TZ) supervisor: done" >> "$SUP"
