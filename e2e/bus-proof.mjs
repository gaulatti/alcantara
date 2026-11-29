#!/usr/bin/env node
// The Program and Preview audio buses, against a running local Alcántara (gaulatti/alcantara#903), measured by tone.
// Two guests call in with a tone each (A 520 Hz, B 990 Hz). The return router publishes `bus:program` and
// `bus:preview`; the operator listens on /calls through the Routes panel's Monitor; the contribution worker sends
// the station's live input to a local RTMP receiver. Each check measures the tones where a listener hears them:
//
//   1. A with Preview audio only: heard on Preview, not on Program, and not on air;
//   2. a routes TAKE moves A to Program (heard within about a second) and on air;
//   3. Off Program takes A off Program and off air, and keeps it on Preview;
//   4. B has no route: off air until cued live, then on Program and on air as before routing, never on Preview;
//   5. negative control: claiming B is heard on Preview, where it is not, fails the same verdict.
//
// It prints one JSON line per step and exits non-zero on the first failure. Nothing secret is printed. It turns A's
// route off, wraps B, revokes both invitations and stops the worker it started.
//
// Needs: the stack (`docker compose up --build`, plus its `air-sink`), ffmpeg on PATH, and the contribution worker's
// dependencies (`npm install` in infra/cumulus/contribution). Configuration (environment): ALCANTARA_API_URL (default
// http://localhost:3000), ALCANTARA_APP_URL (default http://localhost:5173), BUS_PROGRAM (default main, the
// operator's default program on /calls), BUS_RENDERER_KEY (default the program's fictional Compose key),
// AIR_SINK_PORT (default 1935), ALCANTARA_OPERATOR_TOKEN (else the local test-auth session), WEBRTC_TIMEOUT_MS
// (default 60000), WEBRTC_HEADED=1.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { SYNTHETIC_MEDIA } from "./synthetic-media.mjs";
import { PRESENT, presentVerdict } from "./routing-levels.mjs";

const API = (process.env.ALCANTARA_API_URL || "http://localhost:3000").replace(
  /\/$/,
  "",
);
const APP = (process.env.ALCANTARA_APP_URL || "http://localhost:5173").replace(
  /\/$/,
  "",
);
const PROGRAM = process.env.BUS_PROGRAM || "main";
// The local Compose stack's fictional key for the program (compose.yml SEED_RENDERER_KEYS); never a deployed key.
const RENDERER_KEY =
  process.env.BUS_RENDERER_KEY ||
  `alrk_local-only-${PROGRAM.replace(/\./g, "-")}`;
const AIR = `rtmp://127.0.0.1:${process.env.AIR_SINK_PORT || "1935"}/live/bus-proof`;
const TIMEOUT = Number(process.env.WEBRTC_TIMEOUT_MS || 60_000);
const TONES = { A: 520, B: 990 };
const program = encodeURIComponent(PROGRAM);
const WORKER = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "infra",
  "cumulus",
  "contribution",
  "worker.mjs",
);

const report = (step, details = {}) =>
  console.log(
    JSON.stringify({ step, at: new Date().toISOString(), ...details }),
  );
class CheckFailed extends Error {}
const fail = (step, details) => {
  report(step, { ok: false, ...details });
  throw new CheckFailed(step);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(path, { method = "GET", body, token } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, json };
}
async function api(path, options) {
  const answer = await call(path, options);
  if (!answer.ok)
    throw new Error(
      `${options?.method ?? "GET"} ${path}: ${answer.status} ${answer.json?.message ?? ""}`.trim(),
    );
  return answer.json;
}

/** The synthetic camera and microphone with this guest's own tone. */
const mediaWithTone = (hz) => {
  const script = SYNTHETIC_MEDIA.replace(
    "osc.frequency.value = 440;",
    `osc.frequency.value = ${hz};`,
  );
  if (!script.includes(`osc.frequency.value = ${hz};`))
    throw new Error(
      "synthetic-media.mjs changed: the tone is no longer where this expects it",
    );
  return script;
};

async function joinGuest(browser, token, name) {
  const invitation = await api("/webrtc/invitations", {
    method: "POST",
    token,
    body: {
      programId: PROGRAM,
      displayName: `Bus check ${name}`,
      expiresInHours: 1,
      returnVideo: "program",
      returnAudioBus: "master",
    },
  });
  const context = await browser.newContext({
    permissions: ["camera", "microphone"],
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(mediaWithTone(TONES[name]));
  // The guest page is not an operator: keep the local test-auth session out of it.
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
    .getByRole("button", { name: /Leave/ })
    .waitFor({ timeout: TIMEOUT });
  await api(`/webrtc/invitations/${encodeURIComponent(invitation.id)}/admit`, {
    method: "POST",
    token,
  });
  await page.getByText(/mix-minus/).waitFor({ timeout: TIMEOUT });
  return {
    name,
    invitation,
    context,
    identity: `guest-${invitation.id}`,
    sourceKey: `guest:${invitation.slotNumber}`,
  };
}

/** Kept in the operator page: every media element it plays, so the monitor's own elements can be measured. */
const CAPTURE_PLAYED = `(() => {
  window.__played = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (!window.__played.includes(this)) window.__played.push(this);
    return play.apply(this, args);
  };
})();`;

/** Runs in the operator page: each tone's level in what the monitor plays, averaged over `seconds`. */
async function monitorLevels({ seconds, tones }) {
  const live = window.__played.filter((element) =>
    element.srcObject?.getAudioTracks?.().some((t) => t.readyState === "live"),
  );
  const context = new AudioContext();
  await context.resume().catch(() => undefined);
  const analyser = context.createAnalyser();
  analyser.fftSize = 8192;
  analyser.smoothingTimeConstant = 0;
  const sources = live.map((element) => {
    const source = context.createMediaStreamSource(element.srcObject);
    source.connect(analyser);
    return source;
  });
  const bins = new Float32Array(analyser.frequencyBinCount);
  const sums = Object.fromEntries(tones.map((hz) => [hz, 0]));
  let samples = 0;
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    analyser.getFloatFrequencyData(bins);
    const width = context.sampleRate / analyser.fftSize;
    for (const hz of tones) {
      let peak = 0;
      for (
        let bin = Math.floor((hz - 10) / width);
        bin <= Math.ceil((hz + 10) / width);
        bin += 1
      )
        peak = Math.max(peak, 10 ** (bins[bin] / 20));
      sums[hz] += peak;
    }
    samples += 1;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  sources.forEach((source) => source.disconnect());
  await context.close();
  return {
    elements: live.length,
    levels: Object.fromEntries(
      tones.map((hz) => [hz, samples ? sums[hz] / samples : 0]),
    ),
  };
}

/** Each tone's amplitude in what reaches the RTMP receiver over `seconds`; nothing on air reads as 0. */
function airLevels(seconds = 3) {
  return new Promise((resolve) => {
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-rw_timeout",
        "4000000",
        "-i",
        AIR,
        "-t",
        String(seconds),
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        "48000",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks = [];
    ffmpeg.stdout.on("data", (chunk) => chunks.push(chunk));
    const timer = setTimeout(
      () => ffmpeg.kill("SIGKILL"),
      (seconds + 8) * 1000,
    );
    ffmpeg.on("close", () => {
      clearTimeout(timer);
      const buffer = Buffer.concat(chunks);
      const samples = new Float32Array(
        buffer.buffer,
        buffer.byteOffset,
        Math.floor(buffer.length / 4),
      );
      // Goertzel: each tone's amplitude, so a 0.1 sine reads 0.1.
      const amplitude = (hz) => {
        if (samples.length < 4800) return 0;
        const k = (2 * Math.PI * hz) / 48000;
        const coefficient = 2 * Math.cos(k);
        let previous = 0;
        let before = 0;
        for (const sample of samples) {
          const next = sample + coefficient * previous - before;
          before = previous;
          previous = next;
        }
        const power =
          previous * previous +
          before * before -
          coefficient * previous * before;
        return (2 * Math.sqrt(Math.max(power, 0))) / samples.length;
      };
      resolve({
        seconds: samples.length / 48000,
        levels: {
          [TONES.A]: amplitude(TONES.A),
          [TONES.B]: amplitude(TONES.B),
        },
      });
    });
  });
}

/** Polls `measure` until each expectation holds, or the deadline passes; answers the last reading. */
async function until(measure, expected, timeoutMs) {
  const started = Date.now();
  let last;
  for (;;) {
    last = await measure();
    const verdicts = Object.fromEntries(
      Object.entries(expected).map(([hz, want]) => [
        hz,
        presentVerdict(last.levels[hz] ?? 0, want),
      ]),
    );
    const ok = Object.values(verdicts).every((verdict) => verdict.ok);
    if (ok || Date.now() - started > timeoutMs)
      return { ok, verdicts, afterMs: Date.now() - started };
  }
}

async function main() {
  const config = await api("/webrtc/config");
  if (!config?.enabled) fail("config", { enabled: Boolean(config?.enabled) });
  const token =
    process.env.ALCANTARA_OPERATOR_TOKEN ||
    (await api("/__test/session?identity=operator-a")).accessToken;
  report("config", { ok: true, program: PROGRAM });

  const browser = await chromium.launch({
    headless: process.env.WEBRTC_HEADED !== "1",
    args: [
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
    ],
  });
  const guests = [];
  let worker = null;
  try {
    for (const name of ["A", "B"])
      guests.push(await joinGuest(browser, token, name));
    const [a, b] = guests;
    report("guests-joined", { ok: true, a: a.sourceKey, b: b.sourceKey });

    // The router: the program's return router page, as the return runner opens it (`?runner=1`, the program's one
    // fixed identity, so an earlier run's router is replaced rather than heard beside this one).
    const router = await (await browser.newContext()).newPage();
    await router.goto(
      `${APP}/return-router/${program}?runner=1#key=${encodeURIComponent(RENDERER_KEY)}`,
    );
    await router.waitForFunction(
      () => document.documentElement.dataset.returnRouter === "connected",
      null,
      { timeout: TIMEOUT },
    );
    report("router-connected", { ok: true });

    // The operator's desk, listening through the Routes panel's Monitor.
    const desk = await (
      await browser.newContext({ viewport: { width: 1440, height: 1000 } })
    ).newPage();
    await desk.addInitScript(CAPTURE_PLAYED);
    await desk.goto(`${APP}/calls`);
    const routesPanel = desk.getByRole("region", { name: "Routes" });
    await routesPanel
      .getByRole("listitem", { name: `Slot ${a.sourceKey.slice(6)}` })
      .waitFor({ timeout: TIMEOUT });
    const listen = async (choice) => {
      await routesPanel
        .getByRole("group", { name: "Bus monitor" })
        .getByRole("button", { name: choice, exact: true })
        .click();
      await sleep(1500);
    };
    const bus =
      (seconds = 2) =>
      () =>
        desk.evaluate(monitorLevels, {
          seconds,
          tones: [TONES.A, TONES.B],
        });
    report("desk-open", { ok: true });

    worker = spawn(process.execPath, [WORKER], {
      env: {
        ...process.env,
        ALCANTARA_API_URL: API,
        WEBRTC_PROGRAM_KEY: RENDERER_KEY,
        PROGRAM_ID: PROGRAM,
        CONTRIBUTION_RTMP_URL: AIR,
        CONTRIBUTION_HEALTH_PORT: process.env.BUS_WORKER_HEALTH_PORT || "18091",
      },
      stdio: ["ignore", "ignore", "ignore"],
    });
    report("worker-started", { ok: true });

    const routes = () => api(`/program/${program}/routes`, { token });
    const patchA = async (fields) => {
      const { version } = await routes();
      await api(
        `/program/${program}/routes/${encodeURIComponent(a.sourceKey)}`,
        {
          method: "PATCH",
          token,
          body: { version, ...fields },
        },
      );
    };
    const check = (step, result, extra = {}) => {
      report(step, {
        ok: result.ok,
        ...result.verdicts,
        afterMs: result.afterMs,
        ...extra,
      });
      if (!result.ok) throw new CheckFailed(step);
    };
    const A = TONES.A;
    const B = TONES.B;

    await patchA({
      previewAudio: true,
      previewVideo: false,
      programAudio: false,
      programVideo: false,
      audioFollowsVideo: false,
    });
    await listen("Preview");
    check(
      "preview-only-on-preview",
      await until(bus(), { [A]: true, [B]: false }, 10_000),
    );
    await listen("Program");
    check(
      "preview-only-not-on-program",
      await until(bus(), { [A]: false, [B]: false }, 10_000),
    );
    check(
      "preview-only-not-on-air",
      await until(() => airLevels(), { [A]: false, [B]: false }, 0),
    );

    const { version } = await routes();
    const takenAt = Date.now();
    const taken = await call(`/program/${program}/routes/take`, {
      method: "POST",
      token,
      body: { version, sourceKeys: [a.sourceKey] },
    });
    if (!taken.ok)
      fail("take-to-program", {
        status: taken.status,
        refusals: taken.json?.checks ?? null,
      });
    const heard = await until(bus(0.5), { [A]: true }, 10_000);
    check("take-to-program", heard, { heardWithinMs: Date.now() - takenAt });
    check(
      "take-on-air",
      await until(() => airLevels(), { [A]: true, [B]: false }, 30_000),
    );

    await patchA({ programAudio: false, programVideo: false });
    check("off-leaves-program", await until(bus(), { [A]: false }, 10_000));
    await listen("Preview");
    check("off-keeps-preview", await until(bus(), { [A]: true }, 10_000));
    check(
      "off-leaves-air",
      await until(() => airLevels(), { [A]: false }, 30_000),
    );

    const cue = (value) =>
      api(
        `/webrtc/rooms/${program}/participants/${encodeURIComponent(b.identity)}/control`,
        {
          method: "POST",
          token,
          body: { type: "cue", cue: value },
        },
      );
    await cue("live");
    await listen("Program");
    check(
      "unrouted-cued-on-program",
      await until(bus(), { [B]: true }, 10_000),
    );
    check(
      "unrouted-cued-on-air",
      await until(() => airLevels(), { [B]: true }, 30_000),
    );
    await listen("Preview");
    const preview = await until(bus(), { [B]: false }, 10_000);
    check("unrouted-never-on-preview", preview);

    // The negative control: the same verdict, asked to find B on Preview, must fail.
    const claimed = presentVerdict((await bus()()).levels[B] ?? 0, true);
    report("negative-control", {
      ok: claimed.ok === false,
      claimed: "B present on Preview",
      verdict: claimed,
      threshold: PRESENT,
    });
    if (claimed.ok) throw new CheckFailed("negative-control");
    await cue("wrap");
  } finally {
    const undo = async (step, work) =>
      work().catch((error) =>
        report("cleanup", { ok: false, step, error: String(error.message) }),
      );
    worker?.kill("SIGTERM");
    if (guests[0])
      await undo("route-off", async () => {
        const { version } = await api(`/program/${program}/routes`, { token });
        await api(
          `/program/${program}/routes/${encodeURIComponent(guests[0].sourceKey)}`,
          {
            method: "PATCH",
            token,
            body: {
              version,
              previewVideo: false,
              previewAudio: false,
              programVideo: false,
              programAudio: false,
            },
          },
        );
      });
    for (const guest of guests) {
      await guest.context.close().catch(() => undefined);
      await undo("revoke-invitation", () =>
        api(`/webrtc/invitations/${encodeURIComponent(guest.invitation.id)}`, {
          method: "DELETE",
          token,
        }),
      );
    }
    await browser.close();
  }
  report("done", { ok: true });
}

main().catch((error) => {
  if (!(error instanceof CheckFailed))
    report("error", { ok: false, error: String(error?.message ?? error) });
  process.exitCode = 1;
});
