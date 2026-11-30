#!/usr/bin/env bash
# Post-deploy radio check on Cumulus (run by Backend Deploy through SSM): Alcántara's own output-confidence verdict
# from its metrics. Passes on the first reading with no radio program silent while playback is expected and no
# unrecovered dead air. Confidence needs a few samples after a restart, so it waits first. Prints no secret.
set -u
wait_first="${1:-45}"
attempts="${2:-8}"
token_file='/etc/alcantara/metrics-token'
port=3006
if docker inspect alcantara-backend >/dev/null 2>&1; then
  port="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' alcantara-backend | sed -n 's/^PORT=//p' | head -n 1)"
  [ -n "$port" ] || port=3006
fi
sleep "$wait_first"
silent='' dead=''
for attempt in $(seq 1 "$attempts"); do
  metrics="$(curl -fsS -m 10 -H "Authorization: Bearer $(cat "$token_file")" "http://127.0.0.1:$port/metrics" 2>/dev/null || true)"
  silent="$(printf '%s\n' "$metrics" | awk '$1 == "alcantara_radio_output_silent_programs" { print $2 }')"
  dead="$(printf '%s\n' "$metrics" | awk '$1 == "alcantara_radio_dead_air_unrecovered_programs" { print $2 }')"
  echo "attempt $attempt: silent programs=${silent:-?} unrecovered dead air=${dead:-?}"
  if [ "${silent:-x}" = 0 ] && [ "${dead:-x}" = 0 ]; then
    echo 'Radio output check passed'
    exit 0
  fi
  sleep 15
done
echo "Radio not confirmed audible after deploy: silent programs=${silent:-?} unrecovered dead air=${dead:-?}"
exit 1
