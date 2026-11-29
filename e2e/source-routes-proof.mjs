#!/usr/bin/env node
// Per-source Preview and Program routes, against a running local Alcántara (gaulatti/alcantara#899, item 4 of #51):
//
//   1. a guest slotted in the scene on air shows on the output page as its route says: with no route (a fresh stack) it
//      shows as before routing; with a route left by an earlier run it shows only with Program video on;
//   2. routing its Preview on (Program off) hides it on the open output page, with no reload, and the routes
//      read back Preview on and Program off: Preview does not reach Program;
//   3. TAKE puts Preview on Program: the open output page shows the guest again, with no reload;
//   4. a TAKE from a stale routes version is refused (409) and changes nothing;
//   5. Off Program hides the guest again, with no reload, and leaves its Preview as it was.
//
// It makes its own guest-slot layout and scene on the scene program, puts it on air, and joins one synthetic guest.
// It prints one JSON line per step and exits non-zero on the first failure. Nothing secret is printed. It puts back
// the scene that was on air and the staged one, deletes the scene and layout it made, turns the guest's route off and
// revokes the invitation.
//
// Configuration (environment): ALCANTARA_API_URL (default http://localhost:3000), ALCANTARA_APP_URL (default
// http://localhost:5173), ROUTES_PROGRAM (default tv-demo), ROUTES_RENDERER_KEY (default the program's fictional
// Compose key from compose.yml), ALCANTARA_OPERATOR_TOKEN (else the local test-auth session), WEBRTC_TIMEOUT_MS
// (default 60000), WEBRTC_HEADED=1.

import { chromium } from "playwright";
import { SYNTHETIC_MEDIA } from "./synthetic-media.mjs";

const API = (process.env.ALCANTARA_API_URL || "http://localhost:3000").replace(
  /\/$/,
  "",
);
const APP = (process.env.ALCANTARA_APP_URL || "http://localhost:5173").replace(
  /\/$/,
  "",
);
const PROGRAM = process.env.ROUTES_PROGRAM || "tv-demo";
// The local Compose stack's fictional key for tv-demo (compose.yml SEED_RENDERER_KEYS); never a deployed key.
const RENDERER_KEY =
  process.env.ROUTES_RENDERER_KEY ||
  `alrk_local-only-${PROGRAM.replace(/\./g, "-")}`;
const TIMEOUT = Number(process.env.WEBRTC_TIMEOUT_MS || 60_000);
const program = encodeURIComponent(PROGRAM);

const report = (step, details = {}) =>
  console.log(
    JSON.stringify({ step, at: new Date().toISOString(), ...details }),
  );
class CheckFailed extends Error {}
const fail = (step, details) => {
  report(step, { ok: false, ...details });
  throw new CheckFailed(step);
};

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

const waitFor = async (check, timeoutMs = TIMEOUT, everyMs = 500) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
};

async function joinGuest(browser, token) {
  const invitation = await api("/webrtc/invitations", {
    method: "POST",
    token,
    body: {
      programId: PROGRAM,
      displayName: "Routes check",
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
  await context.addInitScript(SYNTHETIC_MEDIA);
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
  return { invitation, context };
}

async function main() {
  const config = await api("/webrtc/config");
  if (!config?.enabled) fail("config", { enabled: Boolean(config?.enabled) });
  const token =
    process.env.ALCANTARA_OPERATOR_TOKEN ||
    (await api("/__test/session?identity=operator-a")).accessToken;
  report("config", { ok: true, program: PROGRAM });

  const before = await api(`/program/${program}/control/state`, { token });
  const original = {
    active: before.activeSceneId ?? null,
    staged: before.stagedSceneId ?? null,
  };
  const browser = await chromium.launch({
    headless: process.env.WEBRTC_HEADED !== "1",
    args: [
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
    ],
  });
  const made = {
    layout: null,
    scene: null,
    assigned: false,
    guest: null,
    sourceKey: null,
  };
  try {
    made.guest = await joinGuest(browser, token);
    const slot = made.guest.invitation.slotNumber;
    if (typeof slot !== "number") fail("guest-slot", { slot: slot ?? null });
    made.sourceKey = `guest:${slot}`;
    report("guest-joined", { ok: true, sourceKey: made.sourceKey });

    made.layout = await api("/layouts", {
      method: "POST",
      token,
      body: { name: "Routes check guest", componentType: "webrtc-guest" },
    });
    made.scene = await api("/scenes", {
      method: "POST",
      token,
      body: {
        name: "Routes check guest",
        layoutId: made.layout.id,
        metadata: { "webrtc-guest": { slotNumber: slot } },
      },
    });
    await api(`/program/${program}/scenes`, {
      method: "POST",
      token,
      body: { sceneId: made.scene.id },
    });
    made.assigned = true;
    // A scene TAKE with a guest slot waits for that guest's video (gaulatti/alcantara#900).
    const activated = await waitFor(
      async () => {
        const answer = await call(`/program/${program}/activate`, {
          method: "POST",
          token,
          body: { sceneId: made.scene.id },
        });
        return answer.ok ? answer : null;
      },
      TIMEOUT,
      2000,
    );
    if (!activated)
      fail("scene-on-air", {
        hint: "the guest-slot scene's TAKE was refused until the timeout",
      });
    report("scene-on-air", { ok: true });

    const output = await (await browser.newContext()).newPage();
    await output.goto(
      `${APP}/program/${program}#key=${encodeURIComponent(RENDERER_KEY)}`,
    );
    await output
      .locator("video")
      .first()
      .waitFor({ state: "attached", timeout: TIMEOUT });
    // A page that reloads loses this mark, so each "no reload" check reads it back.
    await output.evaluate(() => {
      window.__routesProofMark = true;
    });
    const hiddenCount = () =>
      output.locator('[data-route-hidden="true"]').count();
    const notReloaded = () =>
      output.evaluate(() => window.__routesProofMark === true);
    const routes = () => api(`/program/${program}/routes`, { token });
    const routeOf = async () =>
      (await routes()).sources.find((s) => s.sourceKey === made.sourceKey);

    const start = await routeOf();
    if (!start) fail("source-listed", { sourceKey: made.sourceKey });
    // Shown with no route (as before routing) or with Program video on; a route left by an earlier run may be off.
    const expectShown =
      start.route === null || start.route.programVideo === true;
    const startsRight = await waitFor(
      async () => ((await hiddenCount()) === 0) === expectShown,
      15_000,
    );
    if (!startsRight)
      fail("starts-as-routed", {
        route: start.route,
        hidden: await hiddenCount(),
      });
    report("starts-as-routed", {
      ok: true,
      route: start.route === null ? null : "existing",
      shown: expectShown,
    });
    let version = (await routes()).version;
    const path = `/program/${program}/routes/${encodeURIComponent(made.sourceKey)}`;
    const patch = async (fields) => {
      version = (
        await api(path, {
          method: "PATCH",
          token,
          body: { version, ...fields },
        })
      ).version;
    };
    const take = (at = version) =>
      call(`/program/${program}/routes/take`, {
        method: "POST",
        token,
        body: { version: at, sourceKeys: [made.sourceKey] },
      });
    const refused = async (answer) => {
      const room = await api(`/webrtc/rooms/${program}/participants`, {
        token,
      }).catch(() => null);
      return {
        status: answer.status,
        refusals: answer.json?.checks ?? null,
        room: (room?.participants ?? []).map(
          ({ slotNumber, connectionState, screening }) => ({
            slotNumber,
            connectionState,
            screening: Boolean(screening),
          }),
        ),
      };
    };
    // Each check below starts from the opposite state, so a page that never changes cannot pass it.
    const becomes = (shown) =>
      waitFor(async () => ((await hiddenCount()) === 0) === shown, 15_000);
    const holds = async (shown, ms = 3000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (((await hiddenCount()) === 0) !== shown) return false;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return true;
    };

    if (!expectShown) {
      await patch({ previewVideo: true, previewAudio: true });
      const first = await take();
      if (!first.ok) fail("setup-on-program", await refused(first));
      version = first.json.version;
      if (!(await becomes(true))) fail("setup-on-program", { shown: false });
      report("setup-on-program", { ok: true });
    }

    await patch({
      previewVideo: true,
      previewAudio: true,
      programVideo: false,
      programAudio: false,
    });
    if (!(await becomes(false)) || !(await notReloaded()))
      fail("off-hides", { reloaded: !(await notReloaded()) });
    report("off-hides", { ok: true, reloaded: false });

    await patch({ previewVideo: false });
    await patch({ previewVideo: true });
    const previewOnly = (await routeOf()).route;
    if (
      !(await holds(false)) ||
      !previewOnly?.previewVideo ||
      previewOnly.programVideo
    )
      fail("preview-does-not-reach-program", { route: previewOnly });
    report("preview-does-not-reach-program", { ok: true, heldHiddenMs: 3000 });

    const taken = await take();
    if (!taken.ok) fail("take-shows", await refused(taken));
    version = taken.json.version;
    if (!(await becomes(true)) || !(await notReloaded()))
      fail("take-shows", { reloaded: !(await notReloaded()) });
    report("take-shows", { ok: true, reloaded: false });

    const stale = await take(version - 1);
    const afterStale = await routes();
    if (
      stale.status !== 409 ||
      afterStale.version !== version ||
      !(await holds(true, 1000))
    )
      fail("stale-take-refused", {
        status: stale.status,
        versionMoved: afterStale.version !== version,
      });
    report("stale-take-refused", { ok: true, status: 409 });

    await patch({ programVideo: false, programAudio: false });
    const afterOff = (await routeOf()).route;
    if (
      !(await becomes(false)) ||
      !(await notReloaded()) ||
      !afterOff?.previewVideo
    )
      fail("off-hides-again", {
        route: afterOff,
        reloaded: !(await notReloaded()),
      });
    report("off-hides-again", { ok: true, previewKept: true, reloaded: false });
  } finally {
    const undo = async (step, work) =>
      work().catch((error) =>
        report("cleanup", { ok: false, step, error: String(error.message) }),
      );
    await undo("restore-on-air", async () => {
      if (original.active !== null)
        await api(`/program/${program}/activate`, {
          method: "POST",
          token,
          body: { sceneId: original.active },
        });
      else await api(`/program/${program}/off-air`, { method: "POST", token });
    });
    await undo("restore-staged", () =>
      api(`/program/${program}/stage`, {
        method: "POST",
        token,
        body: { sceneId: original.staged },
      }),
    );
    if (made.sourceKey)
      await undo("route-off", async () => {
        const { version } = await api(`/program/${program}/routes`, { token });
        await api(
          `/program/${program}/routes/${encodeURIComponent(made.sourceKey)}`,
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
    if (made.assigned)
      await undo("unassign-scene", () =>
        api(`/program/${program}/scenes/${made.scene.id}`, {
          method: "DELETE",
          token,
        }),
      );
    if (made.scene)
      await undo("delete-scene", () =>
        api(`/scenes/${made.scene.id}`, { method: "DELETE", token }),
      );
    if (made.layout)
      await undo("delete-layout", () =>
        api(`/layouts/${made.layout.id}`, { method: "DELETE", token }),
      );
    if (made.guest) {
      await made.guest.context.close().catch(() => undefined);
      await undo("revoke-invitation", () =>
        api(
          `/webrtc/invitations/${encodeURIComponent(made.guest.invitation.id)}`,
          { method: "DELETE", token },
        ),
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
