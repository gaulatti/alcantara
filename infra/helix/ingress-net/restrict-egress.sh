#!/bin/sh
# gaulatti/alcantara#896: restrict Ingress egress to public addresses.
#
# Runs in the network namespace Ingress shares (network_mode: service:ingress-net), with NET_ADMIN, which Ingress
# itself does not have. The rules live in that namespace only: nothing on the host or in other containers changes.
# Allowed: loopback (Docker's DNS), answers to connections made to it, the Compose network this container is on
# (LiveKit and Redis) except its gateway, and public addresses. Refused: everything else.
set -eu

V4_REFUSED="0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24
192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4"
V6_REFUSED="::/128 ::ffff:0:0/96 64:ff9b::/96 100::/64 fc00::/7 fe80::/10 fec0::/10 ff00::/8"

gateway=$(ip -4 route show default | awk '{print $3; exit}')
device=$(ip -4 route show default | awk '{print $5; exit}')
subnet=$(ip -4 route show dev "$device" scope link | awk '{print $1; exit}')
[ -n "$gateway" ] && [ -n "$subnet" ] || { echo "ingress-net: no default route to restrict" >&2; exit 1; }

iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -d "$gateway" -j REJECT
iptables -A OUTPUT -d "$subnet" -j ACCEPT
for range in $V4_REFUSED; do
  iptables -A OUTPUT -d "$range" -j REJECT
done

# IPv6 only where the container has it; the same rule, with no local network allowed.
if grep -qv ' lo$' /proc/net/if_inet6 2>/dev/null; then
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -o lo -j ACCEPT
  ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  for range in $V6_REFUSED; do
    ip6tables -A OUTPUT -d "$range" -j REJECT
  done
fi

echo "ingress-net: egress restricted (network $subnet allowed, gateway $gateway refused)"
touch /tmp/restricted
exec sleep 2147483647
