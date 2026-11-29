#!/usr/bin/env node
// Call recording against a running local Alcántara (gaulatti/alcantara#897):
//
//   1. a guest joins and is admitted, and a second one waits unadmitted in screening;
//   2. the operator starts recording: the admitted guest's camera and microphone get a file each;
//   3. a guest admitted after Start is recorded too; the one still in screening never is;
//   4. the room reports that it is being recorded;
//   5. Egress is killed and started again: every source gets a new file;
//   6. Stop: the files end, and each completed object is in the local bucket and decodes.
//
// It uses `docker compose` to kill Egress and to read the bucket, so run it from the machine the stack runs on:
//   COMPOSE_PROJECT_NAME=… node recording-proof.mjs
// Configuration: ALCANTARA_API_URL, ALCANTARA_APP_URL, ALCANTARA_PROGRAM_ID, WEBRTC_TIMEOUT_MS, as the other proofs.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { SYNTHETIC_MEDIA } from "./synthetic-media.mjs";

const require = createRequire(import.meta.url);
const LIVEKIT_UMD = join(
  dirname(require.resolve("livekit-client")),
  "livekit-client.umd.js",
);
const API = process.env.ALCANTARA_API_URL || "http://localhost:3000";
const APP = process.env.ALCANTARA_APP_URL || "http://localhost:5173";
const PROGRAM = process.env.ALCANTARA_PROGRAM_ID || "radio-demo.fm";
const TIMEOUT = Number(process.env.WEBRTC_TIMEOUT_MS || 90_000);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUCKET = "alcantara-call-recordings-local";

const report = (step, details = {}) =>
  console.log(
    JSON.stringify({ step, at: new Date().toISOString(), ...details }),
  );
const check = (step, ok, details = {}) => {
  report(step, { ok, ...details });
  if (!ok) throw new Error(`failed: ${step}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const compose = (...args) =>
  execFileSync("docker", ["compose", ...args], {
    cwd: ROOT,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

let token;
async function api(path, { method = "GET", body } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${json?.message}`);
  return json;
}
const recordingPath = `/webrtc/rooms/${encodeURIComponent(PROGRAM)}/recording`;

async function until(step, predicate) {
  const deadline = Date.now() + TIMEOUT;
  let status;
  while (Date.now() < deadline) {
    status = await api(recordingPath);
    if (status.recording && predicate(status.recording)) return status.recording;
    await sleep(1000);
  }
  check(step, false, { status });
}
/** Whether each of the guest's two sources has a file in `statuses` at `attempt` or later. */
const covered = (files, identity, attempt, statuses = ["recording"]) =>
  ["camera", "microphone"].every((source) =>
    files.some(
      (file) =>
        file.participantIdentity === identity &&
        file.source === source &&
        file.attempt >= attempt &&
        statuses.includes(file.status),
    ),
  );

const browser = await chromium.launch({
  args: [
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
  ],
});
const invitations = [];

async function guest(name, { admit }) {
  const invitation = await api("/webrtc/invitations", {
    method: "POST",
    body: {
      programId: PROGRAM,
      displayName: `Recording check ${name}`,
      expiresInHours: 1,
      returnVideo: "program",
      returnAudioBus: "master",
    },
  });
  invitations.push(invitation);
  const context = await browser.newContext({
    permissions: ["camera", "microphone"],
  });
  await context.addInitScript(SYNTHETIC_MEDIA);
  await context.route("**/__test/session**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        accessToken: "",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: { sub: "", id: "", name: "", email: "" },
      }),
    }),
  );
  const page = await context.newPage();
  await page.goto(`${APP}${invitation.invitationPath}`);
  await page
    .getByRole("button", { name: /Speaker test/ })
    .click({ timeout: TIMEOUT });
  await page.getByLabel(/I am wearing headphones/).check({ timeout: TIMEOUT });
  await page
    .getByRole("button", { name: /Join studio/ })
    .click({ timeout: TIMEOUT });
  await page
    .getByText(/Waiting for the producer to let you in/)
    .waitFor({ timeout: TIMEOUT });
  if (admit) {
    await api(`/webrtc/invitations/${invitation.id}/admit`, { method: "POST" });
    await page.getByText(/mix-minus/).waitFor({ timeout: TIMEOUT });
  }
  report("guest", { name, admitted: admit });
  return { identity: `guest-${invitation.id}`, page };
}

const scratch = mkdtempSync(join(tmpdir(), "recording-proof-"));
try {
  token = (await api("/__test/session?identity=operator-a")).accessToken;
  // An earlier run that was interrupted may have left a recording open.
  await api(`${recordingPath}/stop`, { method: "POST" });
  const first = await guest("first", { admit: true });
  const screened = await guest("screened", { admit: false });

  await api(`${recordingPath}/start`, { method: "POST" });
  await until("first-recorded", (r) => covered(r.files, first.identity, 1));
  report("first-recorded", { ok: true });

  const late = await guest("late", { admit: true });
  await until("late-recorded", (r) => covered(r.files, late.identity, 1));
  report("late-recorded", { ok: true });

  const watcher = await (
    await browser.newContext({ permissions: ["camera", "microphone"] })
  ).newPage();
  const blank = `${APP}/__recording-check`;
  await watcher.route(blank, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Recording</title>",
    }),
  );
  await watcher.goto(blank);
  await watcher.addScriptTag({ path: LIVEKIT_UMD });
  const flagged = await watcher.evaluate(
    async ({ serverUrl, token }) => {
      const room = new window.LivekitClient.Room();
      await room.connect(serverUrl, token);
      const deadline = Date.now() + 15_000;
      while (!room.isRecording && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 200));
      const recording = room.isRecording;
      await room.disconnect();
      return recording;
    },
    await api("/webrtc/operator-token", {
      method: "POST",
      body: { programId: PROGRAM },
    }),
  );
  check("room-says-recording", flagged === true);

  await sleep(10_000);
  compose("kill", "egress");
  report("egress-killed");
  await sleep(10_000);
  compose("start", "egress");
  report("egress-started");
  await until(
    "recorded-again",
    (r) =>
      covered(r.files, first.identity, 2) && covered(r.files, late.identity, 2),
  );
  report("recorded-again", { ok: true });
  await sleep(15_000);

  await api(`${recordingPath}/stop`, { method: "POST" });
  const done = await until(
    "all-ended",
    (r) =>
      !r.active &&
      r.files.every((file) => ["complete", "failed"].includes(file.status)),
  );
  report("all-ended", {
    ok: true,
    files: done.files.map((f) => `${f.source}#${f.attempt}:${f.status}`),
  });
  check(
    "screening-not-recorded",
    done.files.every((file) => file.participantIdentity !== screened.identity),
  );
  check(
    "other-participants-not-recorded",
    done.files.every((file) =>
      [first.identity, late.identity].includes(file.participantIdentity),
    ),
  );

  const listed = compose(
    "exec",
    "-T",
    "localstack",
    "awslocal",
    "s3",
    "ls",
    `s3://${BUCKET}/`,
    "--recursive",
  )
    .toString()
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[3])
    .filter(Boolean);
  for (const file of done.files.filter((f) => f.status === "complete")) {
    const key = listed.find(
      (name) =>
        name.startsWith(`${file.objectKey}.`) && !name.endsWith(".json"),
    );
    check("object-stored", Boolean(key), { objectKey: file.objectKey });
    const local = join(scratch, key.split("/").pop());
    writeFileSync(
      local,
      compose(
        "exec",
        "-T",
        "localstack",
        "awslocal",
        "s3",
        "cp",
        `s3://${BUCKET}/${key}`,
        "-",
      ),
    );
    // Decodes the whole file; ffmpeg exits non-zero, or prints no time, for one that does not.
    const decoded = execFileSync(
      "sh",
      ["-c", 'ffmpeg -v error -stats -i "$1" -f null - 2>&1', "sh", local],
      { encoding: "utf8" },
    );
    const time = [...decoded.matchAll(/time=(\d+:\d+:\d+\.\d+)/g)].pop()?.[1];
    check("object-decodes", Boolean(time) && time !== "00:00:00.00", {
      file: `${file.source}#${file.attempt}`,
      extension: key.split(".").pop(),
      time,
    });
  }
  check(
    "every-source-has-a-complete-file",
    covered(done.files, first.identity, 2, ["complete"]) &&
      covered(done.files, late.identity, 2, ["complete"]),
  );
} finally {
  await api(`${recordingPath}/stop`, { method: "POST" }).catch(() => undefined);
  await browser.close();
  for (const invitation of invitations)
    await api(`/webrtc/invitations/${invitation.id}`, {
      method: "DELETE",
    }).catch(() => undefined);
  rmSync(scratch, { recursive: true, force: true });
}
