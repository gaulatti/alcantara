#!/usr/bin/env python3
"""gaulatti/alcantara#896: ingress.yaml for LiveKit Ingress on Helix.

Usage: render-ingress-config.py <livekit.yaml>

The LiveKit key comes from the livekit.yaml already on the host; there is no other secret.
The rest is infra/ingress.production.example.yaml's settings. Never prints a value to stderr.
"""
import json
import re
import sys


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def livekit_key(text):
    """The one `"key": "secret"` pair under `keys:`, as print-livekit-config.mjs writes it."""
    pair = re.search(r'^keys:\n  ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*")$', text, re.M)
    if not pair:
        fail("livekit.yaml has no key pair")
    return json.loads(pair.group(1)), json.loads(pair.group(2))


def render(livekit_yaml):
    key, key_secret = livekit_key(livekit_yaml)
    quote = json.dumps
    return "\n".join(
        [
            "logging:",
            "  level: warn",
            f"api_key: {quote(key)}",
            f"api_secret: {quote(key_secret)}",
            "ws_url: ws://livekit:7880",
            "redis:",
            "  address: redis:6379",
            "health_port: 8081",
            "prometheus_port: 8082",
            "whip_port: 8080",
            "http_relay_port: 9090",
            "rtc_config:",
            "  udp_port: 7885",
            "  use_external_ip: true",
            "cpu_cost:",
            "  rtmp_cpu_cost: 2.0",
            "  whip_cpu_cost: 2.0",
            "  whip_bypass_transcoding_cpu_cost: 0.1",
            "  url_cpu_cost: 2.0",
            "  min_idle_ratio: 0.3",
            # RTMP is on for Croccante's program monitor only (the panel's on-air feed). compose publishes it on
            # Helix's LAN address, never on the router: no external publisher reaches it. ADR 001's key-logging
            # gate: compose filters the RTMP library's publishing-name lines out of Ingress's output.
            "rtmp_port: 1935",
            "",
        ]
    )


def main(argv):
    if len(argv) != 2:
        fail("usage: render-ingress-config.py <livekit.yaml>")
    with open(argv[1], encoding="utf-8") as handle:
        sys.stdout.write(render(handle.read()))


if __name__ == "__main__":
    main(sys.argv)
