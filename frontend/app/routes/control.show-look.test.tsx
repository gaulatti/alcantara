import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { controlServer, stubConsoleBrowser, type ControlServer } from "../../test/controlKit";

// The operator's words: "settings like world clocks, logo, progress... should be global and not per scene". The
// Director tab of a TV show carries the show-wide look, saved for the whole program.

const account = vi.hoisted(() => ({ permissions: [] as string[] }));
const sse = vi.hoisted(() => ({ send: (_: unknown) => {} }));
vi.mock("../hooks/useFeatures", () => ({
  useFeatures: () => ({
    loading: false,
    context: null,
    hasPermission: (permission: string) => account.permissions.includes(permission),
  }),
}));
vi.mock("../hooks/useProgramEvents", () => ({
  useProgramEvents: (options: { onMessage: (data: unknown) => void }) => {
    sse.send = options.onMessage;
    return { isConnected: true };
  },
}));
vi.mock("../utils/globalProgram", () => ({ useGlobalProgramId: () => ["main"] }));
vi.mock("../contexts/ConsolePreferencesContext", async (original) => {
  const actual = await original<typeof import("../contexts/ConsolePreferencesContext")>();
  return {
    ...actual,
    useConsolePreferences: () => ({
      profile: actual.defaultConsoleProfile("desktop"),
      updateProfile: vi.fn(),
    }),
  };
});
vi.mock("../components/calls/CallersPanel", () => ({
  CallersPanel: () => <section aria-label="Callers">Callers</section>,
}));
vi.mock("../components/ManualRundown", () => ({
  default: () => <section aria-label="Rundown">Rundown</section>,
}));

import Control from "./control";

const scene = {
  id: 1,
  name: "Fictional stage scene",
  layoutId: 1,
  metadata: JSON.stringify({ header: { show: false } }),
  layout: { id: 1, name: "Fixture layout", componentType: "header" },
};
const stateOf = (type: "tv" | "radio" | "both", look: unknown = null) => ({
  id: 1,
  programId: "main",
  type,
  activeSceneId: null,
  stagedSceneId: 1,
  stagedScene: scene,
  fadeToBlack: false,
  look,
  scenes: [{ id: 1, sceneId: 1, position: 0, scene }],
  mediaGroups: [],
});

let server: ControlServer;
function serve(type: "tv" | "radio" | "both", look: unknown = null) {
  server = controlServer({
    "GET /scenes": Response.json([scene]),
    "GET /instants": Response.json([]),
    "GET /songs?limit=0": Response.json([]),
    "GET /program/main/state": Response.json(stateOf(type, look)),
    "GET /program/main/media-groups": Response.json([]),
    "GET /program/main/audio-bus": Response.json({ songSequence: null, songQueue: [] }),
  });
}

beforeEach(() => {
  account.permissions = ["alcantara:program:operate", "alcantara:flight:read", "alcantara:webrtc:operate"];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  stubConsoleBrowser();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = () =>
  render(
    <MemoryRouter>
      <Control />
    </MemoryRouter>,
  );
const row = (name: string) => within(screen.getByRole("group", { name }));
const pressed = (name: string) =>
  row(name)
    .getAllByRole("button")
    .filter((button) => button.getAttribute("aria-pressed") === "true")
    .map((button) => button.textContent);

it("shows the show look under the rundown in the Director tab, read from the program's state", async () => {
  serve("tv", { showWorldClocks: false });
  open();
  const look = await screen.findByRole("region", { name: "Show look" });
  expect((await screen.findByRole("region", { name: "Rundown" })).nextElementSibling).toBe(look);
  expect(pressed("World clocks")).toEqual(["Off"]);
  expect(pressed("Logo")).toEqual(["Per scene"]);
  expect(pressed("Song progress")).toEqual(["Per scene"]);
});

it("saves a change for the whole show and shows what the server answered", async () => {
  serve("both", { showWorldClocks: false });
  server.answer("PUT /program/main/look", Response.json(stateOf("both", { showWorldClocks: false, showLogo: false })));
  open();
  await screen.findByRole("region", { name: "Show look" });
  fireEvent.click(row("Logo").getByRole("button", { name: "Off" }));
  await waitFor(() => expect(pressed("Logo")).toEqual(["Off"]));
  expect(server.requests("PUT /program/main/look")).toEqual([
    { showWorldClocks: false, showLogo: false, showPlaybackProgress: null },
  ]);
});

it("says so on the desk when the look could not be saved, and keeps what is stored", async () => {
  serve("tv");
  open();
  await screen.findByRole("region", { name: "Show look" });
  fireEvent.click(row("Logo").getByRole("button", { name: "Off" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/The show look did not change/);
  expect(pressed("Logo")).toEqual(["Per scene"]);
});

it("follows a look changed from another desk", async () => {
  serve("tv");
  open();
  await screen.findByRole("region", { name: "Show look" });
  await act(async () => sse.send({ type: "program_look", programId: "main", look: { showPlaybackProgress: true }, state: stateOf("tv", { showPlaybackProgress: true }) }));
  await waitFor(() => expect(pressed("Song progress")).toEqual(["On"]));
});

it("shows the look to someone who cannot operate, with nothing to press", async () => {
  account.permissions = ["alcantara:flight:read"];
  serve("tv", { showLogo: true });
  open();
  await screen.findByRole("region", { name: "Show look" });
  expect(pressed("Logo")).toEqual(["On"]);
  for (const button of row("Logo").getAllByRole("button")) expect(button).toBeDisabled();
});

it("does not show it on a radio program", async () => {
  serve("radio");
  open();
  await screen.findAllByRole("button");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("region", { name: "Show look" })).toBeNull();
});
