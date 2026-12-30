import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ManualRundown from "./ManualRundown";
import type { FlightCue, FlightSequence } from "../models/broadcast";
import {
  activateFlightSequence,
  fetchFlightSequences,
  goFlight,
  playFromFlight,
} from "../services/flight";
import { fetchRecipes } from "../services/recipes";
import { fetchAllMediaLabels } from "../services/mediaLabels";
import { RUNDOWN_FORBIDDEN } from "../utils/rundownForbidden";
import { rundown, stubDialog, stubLibrary } from "../../test/manualRundownKit";

// The Director tab carries the rundown's on-air controls (the runtime and the Show pad) under the callers, so the
// operator presses GO and unmutes a caller on one page. Embedded, the rundown brings no page, nothing to create or
// edit, and nothing at all when there is no rundown to run.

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
const features = vi.hoisted(() => ({ permissions: ["alcantara:flight:operate"] }));
vi.mock("../hooks/useFeatures", () => ({
  useFeatures: () => ({
    context: null,
    loading: false,
    hasPermission: (permission: string) => features.permissions.includes(permission),
  }),
}));
vi.mock("@gaulatti/bleecker", async (original) => {
  const kit = await import("../../test/manualRundownKit");
  return kit.nativeSelect(original as () => Promise<typeof import("@gaulatti/bleecker")>);
});

const ITEMS: FlightCue[] = [
  { id: "go_alfa", kind: "waitForGo", label: "Go: Alfa" },
  { id: "pause", kind: "wait", durationMs: 1000 },
  { id: "go_cameras", kind: "waitForGo", label: "Go: back to cameras" },
];

let store: FlightSequence[] = [];
let fetchMock: ReturnType<typeof stubLibrary>;

beforeEach(() => {
  stubDialog();
  features.permissions = ["alcantara:flight:operate"];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(fetchRecipes).mockResolvedValue([] as never);
  vi.mocked(fetchAllMediaLabels).mockResolvedValue([] as never);
  vi.mocked(fetchFlightSequences).mockImplementation(async () => store);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(activeFlightSequenceId: number | null = 1) {
  fetchMock = stubLibrary({ state: { activeFlightSequenceId, scenes: [] } });
  return render(
    <MemoryRouter>
      <ManualRundown embedded />
    </MemoryRouter>,
  );
}

it("shows the runtime and the Show pad alone, with no page header, New rundown or editor", async () => {
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  open();
  const section = await screen.findByRole("region", { name: "Rundown" });
  expect(within(section).getByText("Runtime")).toBeVisible();
  expect(within(section).getByRole("button", { name: "GO" })).toBeVisible();
  const pad = within(section).getByRole("region", { name: "Show pad" });
  expect(within(pad).getAllByRole("button")).toHaveLength(2);
  // A long show scrolls inside its own box, under the runtime.
  expect(screen.getByTestId("embedded-show-pad").className).toContain("overflow-y-auto");
  expect(screen.getByTestId("embedded-show-pad").className).toContain("max-h-[40vh]");

  expect(screen.queryByText("Program: main")).toBeNull();
  expect(screen.queryByRole("button", { name: /new rundown/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Play now: / })).toBeNull();
  expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /loop/i })).toBeNull();
  expect(screen.queryByRole("form", { name: "Announce now" })).toBeNull();
  // One rundown, already on air: named, with nothing to choose.
  expect(screen.queryByRole("combobox", { name: "Rundown on air" })).toBeNull();
  expect(within(section).getByText("Sarà Sanremo")).toBeVisible();
  expect(within(section).getByRole("link", { name: "Edit rundown" })).toHaveAttribute("href", "/flight");
  // The song catalog is the editor's; the Director page does not read it.
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/songs"))).toBe(false);
});

it("presses GO and a Show pad moment from the embedded view", async () => {
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  open();
  vi.mocked(goFlight).mockResolvedValueOnce({ ok: true } as never);
  fireEvent.click(await screen.findByRole("button", { name: "GO" }));
  expect(goFlight).toHaveBeenCalledWith("main");
  expect(await screen.findByText("Advanced.")).toBeVisible();
  vi.mocked(playFromFlight).mockResolvedValueOnce({ ok: true });
  fireEvent.click(screen.getByRole("button", { name: "On air now: Back to cameras" }));
  expect(playFromFlight).toHaveBeenCalledWith("main", "go_cameras");
});

it("keeps the Show pad from an account that may not operate the flight", async () => {
  features.permissions = ["alcantara:flight:read"];
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  open();
  await screen.findByRole("region", { name: "Rundown" });
  expect(screen.queryByRole("region", { name: "Show pad" })).toBeNull();
});

it("offers the rundown picker when there are several rundowns, and puts the chosen one on", async () => {
  store = [rundown(1, "Sarà Sanremo", ITEMS), rundown(2, "Second night", [])];
  vi.mocked(activateFlightSequence).mockResolvedValue({ ok: true } as never);
  open();
  const picker = await screen.findByRole("combobox", { name: "Rundown on air" });
  fireEvent.change(picker, { target: { value: "2" } });
  await waitFor(() => expect(activateFlightSequence).toHaveBeenCalledWith("main", 2));
});

it("offers the picker for a single rundown that is not on yet", async () => {
  store = [rundown(1, "Sarà Sanremo", ITEMS)];
  open(null);
  expect(await screen.findByRole("combobox", { name: "Rundown on air" })).toBeVisible();
  expect(screen.getByText("No active rundown.")).toBeVisible();
});

it("renders nothing when the program has no rundowns", async () => {
  store = [];
  const { container } = open(null);
  await waitFor(() => expect(fetchFlightSequences).toHaveBeenCalled());
  await waitFor(() => expect(fetchRecipes).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  expect(screen.queryByText("No rundowns yet")).toBeNull();
});

it("renders nothing, and says nothing, when the account may not read rundowns", async () => {
  vi.mocked(fetchFlightSequences).mockRejectedValue(new Error(RUNDOWN_FORBIDDEN));
  const { container } = open();
  await waitFor(() => expect(fetchFlightSequences).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(container).toBeEmptyDOMElement();
  expect(screen.queryByText("Rundowns are not available")).toBeNull();
  expect(screen.queryByText("Failed to load rundown data.")).toBeNull();
});
