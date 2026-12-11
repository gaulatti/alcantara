import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ManualRundown from "./ManualRundown";
import type { FlightCue, FlightSequence } from "../models/broadcast";
import { fetchFlightSequences, playFromFlight, updateFlightSequence } from "../services/flight";
import { expandRecipe, fetchRecipes } from "../services/recipes";
import { waitFor } from "@testing-library/react";
import { fetchAllMediaLabels } from "../services/mediaLabels";
import { instant, rundown, song, stubDialog, stubLibrary } from "../../test/manualRundownKit";

// Play now: one press fires any announcement of the active rundown at once, in any order. It shows on each
// hold cue and on each recipe use, only for an account that may operate the flight.

vi.mock("../services/flight", () => ({
  fetchFlightSequences: vi.fn(),
  updateFlightSequence: vi.fn(),
  createFlightSequence: vi.fn(),
  deleteFlightSequence: vi.fn(),
  activateFlightSequence: vi.fn(),
  deactivateFlightSequence: vi.fn(),
  startFlight: vi.fn(),
  stopFlight: vi.fn(),
  goFlight: vi.fn(),
  resetFlight: vi.fn(),
  playFromFlight: vi.fn(),
  fetchFlightRuntime: vi.fn(),
}));
vi.mock("../services/recipes", () => ({ fetchRecipes: vi.fn(), expandRecipe: vi.fn() }));
vi.mock("../services/mediaLabels", () => ({ fetchAllMediaLabels: vi.fn() }));
vi.mock("../hooks/useSSE", () => ({ useSSE: () => ({ isConnected: false }) }));
vi.mock("../utils/globalProgram", () => ({ useGlobalProgramId: () => ["main"] }));
const features = vi.hoisted(() => ({ loading: false, permissions: ["alcantara:flight:operate"] }));
vi.mock("../hooks/useFeatures", () => ({
  useFeatures: () => ({
    context: null,
    loading: features.loading,
    hasPermission: (permission: string) => features.permissions.includes(permission),
  }),
}));
vi.mock("@gaulatti/bleecker", async (original) => {
  const kit = await import("../../test/manualRundownKit");
  return kit.nativeSelect(original as () => Promise<typeof import("@gaulatti/bleecker")>);
});

const RECIPE = {
  id: 7,
  name: "Announce",
  revision: 1,
  steps: ["bumper", "song"],
  returnSceneId: null,
  bumperSceneId: 3,
  slideshowSceneId: null,
  transitionId: "cut",
  holdMs: 0,
};
const USE = "use_aaaaaaaaaaaa";
const ITEMS: FlightCue[] = [
  { id: `go_${USE}`, kind: "waitForGo", label: "Go: Alfa" },
  {
    id: `${USE}.bumper`,
    kind: "scene",
    sceneId: 3,
    transitionId: "cut",
    recipeUse: { useId: USE, recipeId: 7, recipeRevision: 1, step: "bumper", params: { artist: "Alfa", labelId: null } },
  } as FlightCue,
  { id: "hold", kind: "waitForGo" },
  { id: "pause", kind: "wait", durationMs: 1000 },
];

let store: FlightSequence[] = [];

beforeEach(() => {
  stubDialog();
  features.loading = false;
  features.permissions = ["alcantara:flight:operate"];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(fetchRecipes).mockResolvedValue([RECIPE] as never);
  vi.mocked(fetchAllMediaLabels).mockResolvedValue([] as never);
  vi.mocked(fetchFlightSequences).mockImplementation(async () => store);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(activeFlightSequenceId: number | null = 1) {
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  stubLibrary({
    state: { activeFlightSequenceId, scenes: [] },
    songs: { data: [song(1, "Harbor Light", "The Lighthouse Keepers")] },
    instants: [instant(5, "Applause")],
  });
  render(<ManualRundown />);
  await screen.findByText("Runtime");
}

it("fires a hold cue at once and says what went on air", async () => {
  await open();
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  fireEvent.click(screen.getAllByRole("button", { name: "Play now: Alfa" })[0]);
  expect(playFromFlight).toHaveBeenCalledWith("main", `go_${USE}`);
  expect(await screen.findByText("On air: Alfa")).toBeVisible();
});

it("names an unlabelled hold cue by its kind", async () => {
  await open();
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  const buttons = screen.getAllByRole("button", { name: /^Play now: / });
  // The labelled hold, the use, the unlabelled hold; the plain wait has none.
  expect(buttons).toHaveLength(3);
  fireEvent.click(buttons[2]);
  expect(playFromFlight).toHaveBeenCalledWith("main", "hold");
});

it("fires a recipe use from its own first cue, and reports a refusal", async () => {
  await open();
  const use = screen.getByRole("region", { name: /Artist: Alfa · Announce/ });
  vi.mocked(playFromFlight).mockRejectedValueOnce(new Error("Cue not found"));
  fireEvent.click(within(use).getByRole("button", { name: "Play now: Alfa" }));
  expect(playFromFlight).toHaveBeenCalledWith("main", `${USE}.bumper`);
  expect(await screen.findByText("Cue not found")).toBeVisible();

  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  fireEvent.click(within(use).getByRole("button", { name: "Play now: Alfa" }));
  expect(await screen.findByText("On air: Alfa")).toBeVisible();
});

it("hides Play now from an account that may not operate the flight", async () => {
  features.permissions = ["alcantara:flight:read"];
  await open();
  expect(screen.queryByRole("button", { name: /Play now/ })).toBeNull();
});

it("hides Play now while the account's permissions are loading", async () => {
  features.loading = true;
  await open();
  expect(screen.queryByRole("button", { name: /Play now/ })).toBeNull();
});

it("hides Play now when no rundown is active", async () => {
  await open(null);
  expect(screen.queryByRole("button", { name: /Play now/ })).toBeNull();
});

// Announce now: type any artist, press Enter, and the bumper plays at once.
const ANNOUNCE = { ...RECIPE, id: 8, name: "Mini bumper", steps: ["bumperPoint", "bumper", "hold", "backToPrevious"] };
const box = () => screen.getByRole("textbox", { name: "Artist to announce" });
const announce = (name: string) => {
  fireEvent.change(box(), { target: { value: name } });
  fireEvent.submit(screen.getByRole("form", { name: "Announce now" }));
};

it("announces an artist already in the rundown from their use, at once", async () => {
  await open();
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  announce(" alfa ");
  expect(await screen.findByText("On air: alfa")).toBeVisible();
  expect(playFromFlight).toHaveBeenCalledWith("main", `${USE}.bumper`);
  expect(expandRecipe).not.toHaveBeenCalled();
  expect(box()).toHaveValue("");
});

it("adds an artist who is not in the rundown behind a hold, then plays them", async () => {
  vi.mocked(fetchRecipes).mockResolvedValue([RECIPE, ANNOUNCE] as never);
  await open();
  const cues: FlightCue[] = [
    { id: "use_nnnnnnnnnnnn.bumper", kind: "scene", sceneId: 3, recipeUse: { useId: "use_nnnnnnnnnnnn", recipeId: 8, recipeRevision: 1, step: "bumper", params: { artist: "Nuovo" } } } as FlightCue,
  ];
  vi.mocked(expandRecipe).mockResolvedValueOnce({ items: cues, issues: [{ code: "artist_label_missing", message: "x" }] });
  vi.mocked(updateFlightSequence).mockImplementation(async (_p, id, patch) => ({ ...store[0], id, items: patch.items! }) as never);
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  announce("Nuovo");
  expect(await screen.findByText("On air: Nuovo")).toBeVisible();
  expect(expandRecipe).toHaveBeenCalledWith("main", 8, { artist: "Nuovo" });
  const saved = vi.mocked(updateFlightSequence).mock.calls[0][2].items!.map((cue) => cue.id);
  expect(saved.slice(-3)).toEqual(["go_use_nnnnnnnnnnnn", "use_nnnnnnnnnnnn.bumper", "end_hold"]);
  expect(playFromFlight).toHaveBeenCalledWith("main", "use_nnnnnnnnnnnn.bumper");
});

it("says so when the program has no announcement recipe, or it has no steps, or the call fails", async () => {
  await open();
  announce("Nuovo");
  expect(await screen.findByText(/No announcement recipe/)).toBeVisible();

  vi.mocked(fetchRecipes).mockResolvedValue([ANNOUNCE] as never);
  cleanup();
  await open();
  vi.mocked(expandRecipe).mockResolvedValueOnce({ items: [], issues: [] });
  announce("Nuovo");
  expect(await screen.findByText("The announcement recipe has no steps.")).toBeVisible();

  vi.mocked(expandRecipe).mockRejectedValueOnce(new Error("expand failed"));
  announce("Altro");
  expect(await screen.findByText("expand failed")).toBeVisible();
  await waitFor(() => expect(box()).not.toBeDisabled());
});

it("does nothing for an empty name, and hides the box without the permission", async () => {
  await open();
  expect(screen.getByRole("button", { name: "Announce now" })).toBeDisabled();
  fireEvent.submit(screen.getByRole("form", { name: "Announce now" }));
  expect(playFromFlight).not.toHaveBeenCalled();
  cleanup();
  features.permissions = ["alcantara:flight:read"];
  await open();
  expect(screen.queryByRole("form", { name: "Announce now" })).toBeNull();
});

// The Show tab: only Announce now, the runtime and the Show pad, one button per moment.
it("shows only the Show pad and the live controls on the Show tab, and plays a moment on one press", async () => {
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  stubLibrary({
    state: { activeFlightSequenceId: 1, scenes: [] },
    songs: { data: [song(1, "Harbor Light", "The Lighthouse Keepers")] },
    instants: [instant(5, "Applause")],
  });
  render(<ManualRundown showOnly />);
  const pad = await screen.findByRole("region", { name: "Show pad" });
  expect(screen.queryByRole("button", { name: /^Play now: / })).toBeNull();
  expect(screen.getByRole("form", { name: "Announce now" })).toBeVisible();
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  fireEvent.click(within(pad).getByRole("button", { name: "On air now: Alfa" }));
  expect(playFromFlight).toHaveBeenCalledWith("main", `go_${USE}`);
  expect(await screen.findByText("On air: Alfa")).toBeVisible();
});

it("hides the Show pad from an account that may not operate the flight", async () => {
  features.permissions = ["alcantara:flight:read"];
  await open();
  expect(screen.queryByRole("region", { name: "Show pad" })).toBeNull();
});
