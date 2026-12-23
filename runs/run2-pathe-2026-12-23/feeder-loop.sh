#!/usr/bin/env bash
cd /Users/thiru/.ship-night/run2 || exit 1
source ~/.ship-night/gitcred.sh; export GIT_TERMINAL_PROMPT=0
exec node --env-file=.env /Users/thiru/Documents/college/nightshift/ship-night/scripts/feeder.ts --releasable 1 --every 10
