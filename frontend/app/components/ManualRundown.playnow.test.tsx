import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ManualRundown from "./ManualRundown";
import type { FlightCue, FlightSequence } from "../models/broadcast";
import { fetchFlightSequences, playFromFlight } from "../services/flight";
import { fetchRecipes } from "../services/recipes";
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
