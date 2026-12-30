import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { controlServer, stubConsoleBrowser } from "../../test/controlKit";

// The operator's words, on air: "the cues should be in director, not here. it's exhausting to be switching pages back
// and forth to unmute". The Director tab of a TV show carries the rundown's on-air controls right under the callers.

const account = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("../hooks/useFeatures", () => ({
  useFeatures: () => ({
    loading: false,
    context: null,
    hasPermission: (permission: string) => account.permissions.includes(permission),
  }),
}));
vi.mock("../hooks/useSSE", () => ({ useSSE: () => ({ isConnected: false }) }));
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
  default: ({ embedded }: { embedded?: boolean }) => (
    <section aria-label="Rundown">{embedded ? "Embedded rundown" : "Rundown page"}</section>
  ),
}));

import Control from "./control";

const scene = {
  id: 1,
  name: "Fictional stage scene",
  layoutId: 1,
  metadata: JSON.stringify({ header: { show: false } }),
  layout: { id: 1, name: "Fixture layout", componentType: "header" },
};

function serve(type: "tv" | "radio" | "both") {
  controlServer({
    "GET /scenes": Response.json([scene]),
    "GET /instants": Response.json([]),
    "GET /songs?limit=0": Response.json([]),
    "GET /program/main/state": Response.json({
      id: 1,
      programId: "main",
      type,
      activeSceneId: null,
      stagedSceneId: 1,
      stagedScene: scene,
      fadeToBlack: false,
      scenes: [{ id: 1, sceneId: 1, position: 0, scene }],
      mediaGroups: [],
    }),
    "GET /program/main/media-groups": Response.json([]),
    "GET /program/main/audio-bus": Response.json({ songSequence: null, songQueue: [] }),
  });
}

beforeEach(() => {
  account.permissions = ["alcantara:flight:read", "alcantara:flight:operate", "alcantara:webrtc:operate"];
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

it("puts the rundown's on-air controls right under the callers in the Director tab of a TV show", async () => {
  serve("tv");
  open();
  const rundown = await screen.findByRole("region", { name: "Rundown" });
  expect(within(rundown).getByText("Embedded rundown")).toBeVisible();
  const callers = screen.getByRole("region", { name: "Callers" });
  expect(callers.nextElementSibling).toBe(rundown);
  // The same deck as CUT and TAKE: nothing to leave the page for.
  expect(screen.getByRole("button", { name: /take to program/i })).toBeVisible();
});

it("shows it for a show that is both radio and TV", async () => {
  serve("both");
  open();
  expect(await screen.findByRole("region", { name: "Rundown" })).toBeVisible();
});

it("does not show it on a radio program", async () => {
  serve("radio");
  open();
  // The radio desk is up (its state has been read) and no rundown came with it.
  await screen.findAllByRole("button");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("region", { name: "Rundown" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Callers" })).toBeNull();
});

it("does not show it to an account that may not read rundowns", async () => {
  account.permissions = ["alcantara:webrtc:operate"];
  serve("tv");
  open();
  await screen.findByRole("region", { name: "Callers" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole("region", { name: "Rundown" })).toBeNull();
});
