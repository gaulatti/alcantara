#!/bin/sh
# gaulatti/alcantara#896: start or update LiveKit Ingress (external sources) on Helix.
#
# Usage: infra/helix/ingress-up.sh <ssh-target>
#
# Run after infra/helix/livekit-up.sh. Do not run it before Helix blocks the Ingress
# container's traffic to private address ranges: Ingress fetches pull sources by itself.
# ingress.yaml is made on Helix from the livekit.yaml already there; nothing secret is
# read here. Exit codes: 1 on any failure.
set -eu

[ "$#" -eq 1 ] || { echo "usage: $0 <ssh-target>" >&2; exit 1; }
target=$1
here=$(cd "$(dirname "$0")" && pwd)
remote_dir='$HOME/.alcantara-livekit'

# The SSH target's login shell may be fish, so every remote command runs in sh.
remote() {
  ssh -o BatchMode=yes "$target" "sh -c '$1'"
}

remote "test -s $remote_dir/livekit.yaml" || {
  echo "LiveKit is not set up on $target; run livekit-up.sh first" >&2
  exit 1
}
scp -q -o BatchMode=yes "$here/compose.livekit.yml" "$here/render-ingress-config.py" "$target:.alcantara-livekit/"
# 0644 inside the 0700 directory: the Ingress container runs as its own user and must read it.
remote "umask 077 && cd $remote_dir && python3 render-ingress-config.py livekit.yaml > ingress.yaml.new && chmod 644 ingress.yaml.new && mv -f ingress.yaml.new ingress.yaml"

# Only the ingress service: LiveKit is not restarted, so calls in progress carry on.
remote "cd $remote_dir && ALCANTARA_SERVICE_DIR=$remote_dir docker compose -f compose.livekit.yml --profile ingress up -d --no-deps --force-recreate ingress"
remote "i=0; until [ \"\$(docker inspect -f {{.State.Health.Status}} alcantara-livekit-ingress)\" = healthy ]; do i=\$((i + 1)); [ \$i -lt 60 ] || exit 1; sleep 2; done" || {
  echo "Ingress did not report healthy within two minutes" >&2
  exit 1
}
echo "Ingress is healthy on $target"
