// gaulatti/alcantara#897: Egress on Helix. egress.yaml is made from the livekit.yaml already on
// the host and the S3 writer's secret, and only egress-up.sh starts the service.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const { renderLivekitServerConfig } = createRequire(import.meta.url)(
  "../../backend/src/config/livekit-server-config.js",
);
const writer = {
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: 'a/b+c="d',
  bucket: "alcantara-call-recordings-000000000000",
  region: "us-east-1",
};

function render(secret) {
  const directory = mkdtempSync(join(tmpdir(), "egress-config-"));
  const livekit = join(directory, "livekit.yaml");
  writeFileSync(
    livekit,
    renderLivekitServerConfig({
      livekitWsUrl: "wss://livekit.example.invalid",
      livekitApiKey: "example-key",
      livekitApiSecret: 'example "secret"',
    }),
  );
  try {
    return spawnSync("python3", [join(here, "render-egress-config.py"), livekit], {
      input: secret,
      encoding: "utf8",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("takes the LiveKit key from livekit.yaml and the writer from the secret", () => {
  const { status, stdout } = render(JSON.stringify(writer));
  assert.equal(status, 0);
  assert.ok(stdout.includes('api_key: "example-key"\n'));
  assert.ok(stdout.includes(`api_secret: ${JSON.stringify('example "secret"')}\n`));
  assert.ok(stdout.includes(`    secret: ${JSON.stringify(writer.secretAccessKey)}\n`));
  assert.ok(stdout.includes(`    bucket: "${writer.bucket}"\n`));
  assert.ok(stdout.includes("ws_url: ws://livekit:7880\n"));
  assert.ok(stdout.includes("backup:\n  prefix: /backup\n"));
});

test("writes nothing, and names only the field, when the secret is incomplete", () => {
  const { status, stdout, stderr } = render(
    JSON.stringify({ ...writer, secretAccessKey: "" }),
  );
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /missing: secretAccessKey/);
  assert.ok(!stderr.includes(writer.accessKeyId));
});

test("the Helix Egress service is opt-in, bounded and publishes nothing", () => {
  const compose = readFileSync(join(here, "compose.livekit.yml"), "utf8");
  const service = /\n {2}egress:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)[1];
  assert.match(service, /profiles: \['egress'\]/);
  assert.match(service, /image: livekit\/egress:v\d+\.\d+\.\d+\n/);
  assert.match(service, /cpus: 4\.0\n/);
  assert.match(service, /mem_limit: 4g\n/);
  assert.doesNotMatch(service, /ports:/);
  const up = readFileSync(join(here, "egress-up.sh"), "utf8");
  assert.match(up, /--profile egress up -d --no-deps --force-recreate egress/);
});
