#!/bin/sh
# gaulatti/alcantara#897: start or update LiveKit Egress (call recording) on Helix.
#
# Usage: infra/helix/egress-up.sh <ssh-target>
#
# Run after infra/helix/livekit-up.sh, from a machine whose AWS credentials can read the
# secret alcantara/call-recording/egress. The secret is streamed over SSH and written only
# inside a 0700 directory on Helix as egress.yaml; it is never printed or written locally.
# Exit codes: 3 when the secret can't be read (Helix is unchanged), 1 on any other failure.
set -eu

[ "$#" -eq 1 ] || { echo "usage: $0 <ssh-target>" >&2; exit 1; }
target=$1
secret_id=${ALCANTARA_EGRESS_SECRET_ID:-alcantara/call-recording/egress}
region=${AWS_REGION:-us-east-1}
here=$(cd "$(dirname "$0")" && pwd)
remote_dir='$HOME/.alcantara-livekit'

# The SSH target's login shell may be fish, so every remote command runs in sh.
remote() {
  ssh -o BatchMode=yes "$target" "sh -c '$1'"
}

secret=$(aws secretsmanager get-secret-value --region "$region" --secret-id "$secret_id" \
  --query SecretString --output text) || {
  echo "The recording secret could not be read; Helix is unchanged" >&2
  exit 3
}

remote "test -s $remote_dir/livekit.yaml" || {
  echo "LiveKit is not set up on $target; run livekit-up.sh first" >&2
  exit 1
}
scp -q -o BatchMode=yes "$here/compose.livekit.yml" "$here/render-egress-config.py" "$target:.alcantara-livekit/"
# 0644 inside the 0700 directory: the Egress container runs as its own user and must read it.
# The backup directory is writable by that user for the same reason.
printf '%s' "$secret" |
  remote "umask 077 && cd $remote_dir && python3 render-egress-config.py livekit.yaml > egress.yaml.new && chmod 644 egress.yaml.new && mv -f egress.yaml.new egress.yaml && mkdir -p egress-backup && chmod 777 egress-backup"
secret=

# Only the egress service: LiveKit is not restarted, so calls in progress carry on.
remote "cd $remote_dir && ALCANTARA_SERVICE_DIR=$remote_dir docker compose -f compose.livekit.yml --profile egress up -d --no-deps --force-recreate egress"
remote "i=0; until [ \"\$(docker inspect -f {{.State.Health.Status}} alcantara-livekit-egress)\" = healthy ]; do i=\$((i + 1)); [ \$i -lt 60 ] || exit 1; sleep 2; done" || {
  echo "Egress did not report healthy within two minutes" >&2
  exit 1
}
echo "Egress is healthy on $target"
