#!/usr/bin/env python3
"""gaulatti/alcantara#897: egress.yaml for LiveKit Egress on Helix.

Usage: render-egress-config.py <livekit.yaml> < secret.json > egress.yaml

The LiveKit key comes from the livekit.yaml already on the host and the S3 writer from the
alcantara/call-recording/egress secret on stdin. Never prints a value to stderr.
"""
import json
import re
import sys

SECRET_FIELDS = ("accessKeyId", "secretAccessKey", "bucket", "region")


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def livekit_key(text):
    """The one `"key": "secret"` pair under `keys:`, as print-livekit-config.mjs writes it."""
    pair = re.search(r'^keys:\n  ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*")$', text, re.M)
    if not pair:
        fail("livekit.yaml has no key pair")
    return json.loads(pair.group(1)), json.loads(pair.group(2))


def render(livekit_yaml, secret_json):
    try:
        secret = json.loads(secret_json)
    except ValueError:
        fail("The recording secret is not JSON")
    missing = [name for name in SECRET_FIELDS if not isinstance(secret.get(name), str) or not secret[name]]
    if missing:
        fail("The recording secret is missing: " + ", ".join(missing))
    key, key_secret = livekit_key(livekit_yaml)
    quote = json.dumps
    return "\n".join(
        [
            f"api_key: {quote(key)}",
            f"api_secret: {quote(key_secret)}",
            "ws_url: ws://livekit:7880",
            "redis:",
            "  address: redis:6379",
            "health_port: 8080",
            "cpu_cost:",
            # Track egress copies a track without transcoding.
            "  track_cpu_cost: 0.2",
            "storage:",
            "  s3:",
            f"    access_key: {quote(secret['accessKeyId'])}",
            f"    secret: {quote(secret['secretAccessKey'])}",
            f"    region: {quote(secret['region'])}",
            f"    bucket: {quote(secret['bucket'])}",
            # A failed upload stays on Helix instead of being lost with the container.
            "backup:",
            "  prefix: /backup",
            "",
        ]
    )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        fail("usage: render-egress-config.py <livekit.yaml>")
    with open(sys.argv[1], encoding="utf-8") as source:
        sys.stdout.write(render(source.read(), sys.stdin.read()))
