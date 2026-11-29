#!/usr/bin/env node
// Audio follows video, against a running local Alcántara (gaulatti/alcantara#904), checked in the routes and by tone
// on the Program bus (`bus:program`, #903), where the operator's /calls Monitor hears it:
//
//   1. with audioFollowsVideo on, a TAKE of a guest's picture also turns its Program audio on, and its tone is on
//      bus:program;
//   2. turning the picture off turns Program audio off, and the tone leaves bus:program;
//   3. with audioFollowsVideo off, the picture and its sound are routed apart: taking the picture off Program leaves
//      the tone on bus:program;
//   4. with audioFollowsVideo off, a TAKE of the picture alone leaves Program audio off and bus:program silent;
//   5. negative control: the same verdict, asked to hear the tone on bus:program with Program audio off, fails.
//
// One guest calls in with a 520 Hz tone. The proof opens the program's return router as the runner does and the
// operator's /calls, listening on Program. It prints one JSON line per step and exits non-zero on the first failure.
// Nothing secret is printed. It puts the guest's route back off, as found, and revokes the invitation.
//
// On macOS with Colima, start the stack with compose.colima.yml (see e2e/README.md), or the pages carry no sound.
// Configuration (environment): ALCANTARA_API_URL (default http://localhost:3000), ALCANTARA_APP_URL (default
// http://localhost:5173), AFV_PROGRAM (default main, the operator's default program on /calls), AFV_RENDERER_KEY
// (default the program's fictional Compose key), ALCANTARA_OPERATOR_TOKEN (else the local test-auth session),
// WEBRTC_TIMEOUT_MS (default 60000), WEBRTC_HEADED=1.

import { chromium } from "playwright";
import { presentVerdict } from "./routing-levels.mjs";
import {
  api,
  call,
  joinGuest,
  localRendererKey,
  openDesk,
  openRouter,
  until,
} from "./bus-listen.mjs";

const PROGRAM = process.env.AFV_PROGRAM || "main";
const RENDERER_KEY = process.env.AFV_RENDERER_KEY || localRendererKey(PROGRAM);
const HZ = 520;
const program = encodeURIComponent(PROGRAM);

const report = (step, details = {}) =>
  console.log(
    JSON.stringify({ step, at: new Date().toISOString(), ...details }),
  );
class CheckFailed extends Error {}

async function main() {
  const token =
    process.env.ALCANTARA_OPERATOR_TOKEN ||
    (await api("/__test/session?identity=operator-a")).accessToken;
  const browser = await chromium.launch({
    headless: process.env.WEBRTC_HEADED !== "1",
    args: [
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
    ],
  });
  let guest = null;
  try {
    guest = await joinGuest(browser, token, {
      program: PROGRAM,
      name: "AFV",
      hz: HZ,
    });
    const source = guest.sourceKey;
    await openRouter(browser, PROGRAM, RENDERER_KEY);
    const { listen, bus } = await openDesk(
      browser,
      source.slice("guest:".length),
      [HZ],
    );
    await listen("Program");
    report("ready", { ok: true, program: PROGRAM, source });

    const routeOf = async () =>
      (await api(`/program/${program}/routes`, { token })).sources.find(
        (entry) => entry.sourceKey === source,
      )?.route ?? null;
    const version = async () =>
      (await api(`/program/${program}/routes`, { token })).version;
    const set = async (fields) =>
      api(`/program/${program}/routes/${encodeURIComponent(source)}`, {
        method: "PATCH",
        token,
        body: { version: await version(), ...fields },
      });
    // The TAKE gate (gaulatti/alcantara#900) refuses a guest whose call is not ready yet, as right after it joins:
    // the TAKE is asked again while the only answer is a 409 that says so, for up to 20 s, and the wait is reported.
    const take = async () => {
      const started = Date.now();
      for (let attempt = 1; ; attempt += 1) {
        const answer = await call(`/program/${program}/routes/take`, {
          method: "POST",
          token,
          body: { version: await version(), sourceKeys: [source] },
        });
        if (answer.ok) {
          if (attempt > 1)
            report("take", {
              ok: true,
              waitedForReadyMs: Date.now() - started,
              attempts: attempt,
            });
          return answer.json;
        }
        const notReady =
          answer.status === 409 && Array.isArray(answer.json?.checks);
        if (!notReady || Date.now() - started > 20_000)
          throw new Error(
            `POST /program/${PROGRAM}/routes/take: ${answer.status} ${answer.json?.message ?? ""}`.trim(),
          );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    const check = (step, routeOk, route, heard) => {
      const ok = routeOk && heard.ok;
      report(step, {
        ok,
        route: route && {
          programVideo: route.programVideo,
          programAudio: route.programAudio,
        },
        tone: heard.verdicts[HZ],
        afterMs: heard.afterMs,
      });
      if (!ok) throw new CheckFailed(step);
    };

    // 1. AFV on, the picture on Preview, TAKE: Program audio follows, and the tone is on the Program bus.
    await set({
      audioFollowsVideo: true,
      previewVideo: true,
      previewAudio: false,
      programVideo: false,
      programAudio: false,
    });
    await take();
    let route = await routeOf();
    check(
      "afv-on-take-heard-on-program",
      route?.programVideo === true && route?.programAudio === true,
      route,
      await until(bus(), { [HZ]: true }, 10_000),
    );

    // 2. The picture off: its sound leaves with it.
    await set({ programVideo: false });
    route = await routeOf();
    check(
      "afv-on-picture-off-leaves-program",
      route?.programVideo === false && route?.programAudio === false,
      route,
      await until(bus(), { [HZ]: false }, 10_000),
    );

    // 3. AFV off: the picture and its sound are routed apart. With both on Program, taking the picture off leaves
    //    the tone on bus:program.
    await set({
      audioFollowsVideo: false,
      previewVideo: true,
      previewAudio: true,
    });
    await take();
    route = await routeOf();
    check(
      "afv-off-take-heard-on-program",
      route?.programVideo === true && route?.programAudio === true,
      route,
      await until(bus(), { [HZ]: true }, 10_000),
    );
    await set({ programVideo: false });
    route = await routeOf();
    check(
      "afv-off-picture-off-tone-stays",
      route?.programVideo === false && route?.programAudio === true,
      route,
      await until(bus(), { [HZ]: true }, 10_000),
    );

    // 4. AFV off, a TAKE of the picture alone leaves Program audio off and the bus silent.
    await set({ programAudio: false, previewVideo: true, previewAudio: false });
    await take();
    route = await routeOf();
    check(
      "afv-off-picture-only-take-stays-silent",
      route?.programVideo === true && route?.programAudio === false,
      route,
      await until(bus(), { [HZ]: false }, 10_000),
    );

    // 5. Negative control: the same verdict, asked to hear the tone on bus:program now that its sound is off, fails.
    const claimed = presentVerdict((await bus()()).levels[HZ] ?? 0, true);
    report("negative-control", {
      ok: claimed.ok === false,
      claimed: "tone on bus:program with Program audio off",
      verdict: claimed,
    });
    if (claimed.ok) throw new CheckFailed("negative-control");
  } finally {
    if (guest) {
      await api(`/program/${program}/routes`, { token })
        .then(({ version }) =>
          api(
            `/program/${program}/routes/${encodeURIComponent(guest.sourceKey)}`,
            {
              method: "PATCH",
              token,
              body: {
                version,
                previewVideo: false,
                previewAudio: false,
                programVideo: false,
                programAudio: false,
                audioFollowsVideo: false,
              },
            },
          ),
        )
        .catch((error) =>
          report("cleanup", {
            ok: false,
            step: "route-off",
            error: String(error.message),
          }),
        );
      await guest.context.close().catch(() => undefined);
      await api(
        `/webrtc/invitations/${encodeURIComponent(guest.invitation.id)}`,
        {
          method: "DELETE",
          token,
        },
      ).catch((error) =>
        report("cleanup", {
          ok: false,
          step: "revoke-invitation",
          error: String(error.message),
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
