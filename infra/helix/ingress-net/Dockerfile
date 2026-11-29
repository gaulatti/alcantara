# gaulatti/alcantara#896: holds the network of LiveKit Ingress and keeps its traffic to public addresses.
FROM alpine:3.22
RUN apk add --no-cache iptables ip6tables
COPY restrict-egress.sh /usr/local/bin/restrict-egress.sh
ENTRYPOINT ["sh", "/usr/local/bin/restrict-egress.sh"]
