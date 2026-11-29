// Shared by the bus proofs (gaulatti/alcantara#903, #904): guests with a tone, the program's return router opened as
// the runner does, and the operator's /calls Monitor, measured where the operator hears it.
import { presentVerdict } from "./routing-levels.mjs";
import { SYNTHETIC_MEDIA } from "./synthetic-media.mjs";

export const API = (
  process.env.ALCANTARA_API_URL || "http://localhost:3000"
).replace(/\/$/, "");
export const APP = (
  process.env.ALCANTARA_APP_URL || "http://localhost:5173"
).replace(/\/$/, "");
export const TIMEOUT = Number(process.env.WEBRTC_TIMEOUT_MS || 60_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The local Compose stack's fictional key for a program (compose.yml SEED_RENDERER_KEYS); never a deployed key. */
export const localRendererKey = (programId) =>
  `alrk_local-only-${programId.replace(/\./g, "-")}`;

export async function call(path, { method = "GET", body, token } = {}) {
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
export async function api(path, options) {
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

export async function joinGuest(browser, token, { program, name, hz }) {
  const invitation = await api("/webrtc/invitations", {
    method: "POST",
    token,
    body: {
      programId: program,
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
  await context.addInitScript(mediaWithTone(hz));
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
export const CAPTURE_PLAYED = `(() => {
  window.__played = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (!window.__played.includes(this)) window.__played.push(this);
    return play.apply(this, args);
  };
})();`;

/** Runs in the operator page: each tone's level in what the monitor plays, averaged over `seconds`. */
export async function monitorLevels({ seconds, tones }) {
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

/** Polls `measure` until each expectation holds, or the deadline passes; answers the last reading. */
export async function until(measure, expected, timeoutMs) {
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

/** The program's return router, opened as the return runner opens it: `?runner=1`, the program's one fixed identity. */
export async function openRouter(browser, program, rendererKey) {
  const router = await (await browser.newContext()).newPage();
  await router.goto(
    `${APP}/return-router/${encodeURIComponent(program)}?runner=1#key=${encodeURIComponent(rendererKey)}`,
  );
  await router.waitForFunction(
    () => document.documentElement.dataset.returnRouter === "connected",
    null,
    {
      timeout: TIMEOUT,
    },
  );
  return router;
}

/**
 * The operator's /calls, the program the operator has chosen (the default is `main`), listening through the Routes
 * panel's Monitor. `waitForSlot` is a guest slot the panel must list first.
 */
export async function openDesk(browser, waitForSlot, tones) {
  const desk = await (
    await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  ).newPage();
  await desk.addInitScript(CAPTURE_PLAYED);
  await desk.goto(`${APP}/calls`);
  const routesPanel = desk.getByRole("region", { name: "Routes" });
  await routesPanel
    .getByRole("listitem", { name: `Slot ${waitForSlot}` })
    .waitFor({ timeout: TIMEOUT });
  return {
    async listen(choice) {
      await routesPanel
        .getByRole("group", { name: "Bus monitor" })
        .getByRole("button", { name: choice, exact: true })
        .click();
      await sleep(1500);
    },
    bus:
      (seconds = 2) =>
      () =>
        desk.evaluate(monitorLevels, { seconds, tones }),
  };
}
