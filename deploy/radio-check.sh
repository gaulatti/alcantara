#!/usr/bin/env bash
# Post-deploy radio check on Cumulus (run by Backend Deploy through SSM): Alcántara's own output-confidence verdict
# from its metrics. Passes on the first reading with no radio program silent while playback is expected and no
# unrecovered dead air, and, when alcantara_radio_output_rms is reported, an output level at or above Alcántara's
# audible threshold (0.001, AUDIO_THRESHOLD). Confidence needs a few samples after a restart, so it waits first.
# Prints no secret.
set -u
wait_first="${1:-45}"
attempts="${2:-8}"
interval="${3:-15}"
token_file="${RADIO_CHECK_TOKEN_FILE:-/etc/alcantara/metrics-token}"
port=3006
if docker inspect alcantara-backend >/dev/null 2>&1; then
  port="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' alcantara-backend | sed -n 's/^PORT=//p' | head -n 1)"
  [ -n "$port" ] || port=3006
fi
sleep "$wait_first"
silent='' dead='' rms=''
for attempt in $(seq 1 "$attempts"); do
  metrics="$(curl -fsS -m 10 -H "Authorization: Bearer $(cat "$token_file")" "http://127.0.0.1:$port/metrics" 2>/dev/null || true)"
  silent="$(printf '%s\n' "$metrics" | awk '$1 == "alcantara_radio_output_silent_programs" { print $2 }')"
  dead="$(printf '%s\n' "$metrics" | awk '$1 == "alcantara_radio_dead_air_unrecovered_programs" { print $2 }')"
  rms="$(printf '%s\n' "$metrics" | awk '$1 == "alcantara_radio_output_rms" { print $2 }')"
  level_ok=1
  if [ -n "$rms" ]; then
    awk -v level="$rms" 'BEGIN { exit !(level + 0 >= 0.001) }' || level_ok=0
  fi
  echo "attempt $attempt: silent programs=${silent:-?} unrecovered dead air=${dead:-?} output rms=${rms:-not reported}"
  if [ "${silent:-x}" = 0 ] && [ "${dead:-x}" = 0 ] && [ "$level_ok" = 1 ]; then
    echo 'Radio output check passed'
    exit 0
  fi
  sleep "$interval"
done
echo "Radio not confirmed audible after deploy: silent programs=${silent:-?} unrecovered dead air=${dead:-?} output rms=${rms:-not reported}"
exit 1
