import { afterEach, expect, it, vi } from "vitest";
import { GUEST_TRANSLATED, guestLang, tr } from "./guestI18n";
import { GUEST_RETURN_COPY } from "./guestReturnCopy";
import { guestOnAirCopy } from "./GuestOnAirState";
import { mediaErrorHelp } from "../../utils/guestMediaHelp";

function browser(language: string, search = "") {
  vi.stubGlobal("navigator", { ...window.navigator, language });
  window.history.replaceState(null, "", `/guest/x${search}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("speaks the browser's language, and English for any other", () => {
  browser("es-CL");
  expect(guestLang()).toBe("es");
  expect(tr("Join studio")).toBe("Entrar al estudio");
  browser("it-IT");
  expect(tr("Join studio")).toBe("Entra in studio");
  browser("de-DE");
  expect(tr("Join studio")).toBe("Join studio");
});

it("lets the link choose the language over the browser", () => {
  browser("es-CL", "?lang=it");
  expect(guestLang()).toBe("it");
  browser("it-IT", "?lang=en");
  expect(tr("Leave")).toBe("Leave");
});

it("fills the places of a text and leaves unknown text as it is", () => {
  browser("es-ES");
  expect(tr("Camera {n}", { n: 2 })).toBe("Cámara 2");
  expect(tr("A message typed by the studio")).toBe("A message typed by the studio");
});

it("has both languages for every text the page builds elsewhere", () => {
  const built = [
    ...Object.values(GUEST_RETURN_COPY),
    ...(["live", "standby"] as const).flatMap((cue) =>
      [true, false].flatMap((studioMuted) =>
        [true, false].flatMap((microphoneEnabled) => {
          const copy = guestOnAirCopy({ cue, studioMuted, microphoneEnabled });
          return [copy.title, copy.body, ...(copy.reason ? [copy.reason] : [])];
        }),
      ),
    ),
    "Now playing",
    "Song progress",
    "Muted",
    "Studio sound level",
    "Your microphone level",
    "{name}: microphone level",
    "Your name in the call",
    "Change name",
    "Your name could not be changed. Try again.",
    ...["NotAllowedError", "NotFoundError", "NotReadableError", "Other"].flatMap((name) =>
      ["iPhone Safari", "Android Chrome/1", "Mac"].flatMap((agent) => {
        const help = mediaErrorHelp(Object.assign(new Error("x"), { name }), agent);
        return [help.title, ...help.steps];
      }),
    ),
  ];
  for (const text of built) {
    expect(GUEST_TRANSLATED.es[text], text).toBeTruthy();
    expect(GUEST_TRANSLATED.it[text], text).toBeTruthy();
  }
  expect(Object.keys(GUEST_TRANSLATED.es)).toEqual(Object.keys(GUEST_TRANSLATED.it));
});
