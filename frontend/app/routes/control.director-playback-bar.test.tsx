import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { controlServer, stubConsoleBrowser } from "../../test/controlKit";

// The operator's words: "the playback bar at the bottom in audio should be always everywhere". Every tab of TV control,
// Director included, carries the bar pinned at the bottom, as Audio does.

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
  return controlServer({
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

it("keeps the playback bar at the bottom of the Director tab, after the rundown, and it works there", async () => {
  const server = serve("tv");
  server.answer("POST /program/main/song/off-air", () => Response.json({ ok: true }));
  render(
    <MemoryRouter>
      <Control />
    </MemoryRouter>,
  );
  // The Director tab: TAKE is on screen, the Audio desk is not.
  expect(await screen.findByRole("button", { name: /take to program/i })).toBeVisible();
  const bar = document.querySelector(".tv-audio-transport");
  expect(bar).not.toBeNull();
  expect(bar).toContainElement(screen.getByLabelText("On-air player"));
  // In the page's flow, after the Director deck and its rundown: the page scrolls above it, nothing sits under it.
  const rundown = await screen.findByRole("region", { name: "Rundown" });
  expect(rundown.compareDocumentPosition(bar as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Stop / Take Off Air" }));
  await waitFor(() => expect(server.requests("POST /program/main/song/off-air")).toHaveLength(1));
});
