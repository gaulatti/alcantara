// gaulatti/alcantara#896: Ingress on Helix and locally. ingress.yaml is made from the
// livekit.yaml already on the host, and only ingress-up.sh starts the production service.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const read = (path) => readFileSync(join(here, path), "utf8");
const { renderLivekitServerConfig } = createRequire(import.meta.url)(
  "../../backend/src/config/livekit-server-config.js",
);

function render(livekitYaml) {
  const directory = mkdtempSync(join(tmpdir(), "ingress-config-"));
  const livekit = join(directory, "livekit.yaml");
  writeFileSync(livekit, livekitYaml);
  try {
    return spawnSync("python3", [join(here, "render-ingress-config.py"), livekit], {
      encoding: "utf8",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("takes the LiveKit key from livekit.yaml and opens RTMP for the program monitor", () => {
  const { status, stdout } = render(
    renderLivekitServerConfig({
      livekitWsUrl: "wss://livekit.example.invalid",
      livekitApiKey: "example-key",
      livekitApiSecret: 'example "secret"',
    }),
  );
  assert.equal(status, 0);
  assert.ok(stdout.includes('api_key: "example-key"\n'));
  assert.ok(stdout.includes(`api_secret: ${JSON.stringify('example "secret"')}\n`));
  assert.ok(stdout.includes("redis:\n  address: redis:6379\n"));
  assert.ok(stdout.includes("\nrtmp_port: 1935\n"));
});

test("Ingress's output loses the RTMP library's stream-key lines before Docker stores it", () => {
  const compose = read("compose.livekit.yml");
  const block = /\n {2}ingress:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)[1];
  assert.match(block, /exec ingress > >\(while IFS= read -r line/);
  assert.match(block, /\*'StreamName = '\*\|\*'PublishingName:'\*\) ;;/);
});

test("refuses a livekit.yaml without a key, saying nothing of its content", () => {
  const { status, stdout, stderr } = render("port: 7880\nsecretvalue\n");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.equal(stderr, "livekit.yaml has no key pair\n");
});

test("production starts Ingress only by hand, with limits", () => {
  const compose = read("compose.livekit.yml");
  const block = /\n {2}ingress:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)[1];
  assert.match(block, /profiles: \['ingress'\]/);
  assert.match(block, /cpus: /);
  assert.match(block, /mem_limit: /);
  assert.match(read("ingress-up.sh"), /--profile ingress up -d --no-deps --force-recreate ingress/);
  assert.doesNotMatch(read("livekit-up.sh"), /ingress/);
});

test("Ingress runs in a network that restricts its egress, and publishes only RTMP on the LAN", () => {
  const compose = read("compose.livekit.yml");
  const block = (name) => new RegExp(`\\n {2}${name}:\\n((?: {4}.*\\n|\\s*\\n)+)`).exec(compose)[1];
  assert.match(block("ingress"), /network_mode: 'service:ingress-net'/);
  assert.doesNotMatch(block("ingress"), /\n {4}ports:|cap_add/);
  assert.match(block("ingress-net"), /cap_add: \['NET_ADMIN'\]/);
  const published = block("ingress-net").match(/^ {6}- '(.+)'$/gm) ?? [];
  assert.deepEqual(published, ["      - '192.168.0.99:1936:1935/tcp'"]);
  const rules = read("ingress-net/restrict-egress.sh");
  for (const range of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7"])
    assert.ok(rules.includes(range), range);
  // The gateway is refused before the local network is allowed.
  assert.ok(rules.indexOf('-d "$gateway" -j REJECT') < rules.indexOf('-d "$subnet" -j ACCEPT'));
});

test("the local stack runs Ingress against its own LiveKit and Redis", () => {
  const compose = read("../../compose.yml");
  const block = /\n {2}ingress:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)[1];
  assert.doesNotMatch(block, /profiles:/);
  assert.match(block, /livekit\/ingress:v1\.5\.0/);
  const config = read("../ingress.dev.yaml");
  assert.match(config, /ws_url: ws:\/\/livekit:7880/);
  assert.match(config, /address: livekit-redis:6379/);
  assert.match(read("../livekit.dev.yaml"), /whip_base_url: http:\/\/localhost:8085\/w/);
});
