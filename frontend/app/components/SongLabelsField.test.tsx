import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SongLabelsField } from "./SongLabelsField";

vi.mock("@gaulatti/bleecker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gaulatti/bleecker")>();
  return {
    ...actual,
    Select: ({ options, onChange, value, ...rest }: any) => (
      <select {...rest} value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option: any) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
  };
});
const services = vi.hoisted(() => ({ labels: vi.fn(), rows: vi.fn(), save: vi.fn() }));
vi.mock("../services/mediaLabels", () => ({ fetchAllMediaLabels: services.labels }));
vi.mock("../services/songLabels", () => ({ fetchSongLabels: services.rows, saveSongLabels: services.save }));

afterEach(() => {
  cleanup();
  Object.values(services).forEach((mock) => mock.mockReset());
});

const mount = async (rows: { songId: number; labelIds: string[] }[] = []) => {
  services.labels.mockResolvedValue([
    { id: "mina", name: "Mina", assetCount: 5 },
    { id: "blanco", name: "Blanco", assetCount: 1 },
  ]);
  services.rows.mockResolvedValue(rows);
  render(<SongLabelsField songId={7} />);
  await waitFor(() => expect(screen.getByLabelText("Add a song label")).not.toBeDisabled());
};
const saveButton = () => screen.getByRole("button", { name: "Save song labels" });

it("attaches one label per artist of a duet, in the order added", async () => {
  await mount();
  expect(saveButton()).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Add a song label"), { target: { value: "blanco" } });
  fireEvent.change(screen.getByLabelText("Add a song label"), { target: { value: "mina" } });
  services.save.mockResolvedValue(undefined);
  fireEvent.click(saveButton());
  await screen.findByText("Song labels saved.");
  expect(services.save).toHaveBeenCalledWith(7, ["blanco", "mina"]);
  expect(saveButton()).toBeDisabled();
});

it("shows this song's labels and goes back to the artist's when all are removed", async () => {
  await mount([
    { songId: 6, labelIds: ["blanco"] },
    { songId: 7, labelIds: ["mina"] },
  ]);
  expect(screen.getByText("Mina (5 images)")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove Mina" }));
  services.save.mockResolvedValue(undefined);
  fireEvent.click(saveButton());
  await screen.findByText("Song labels removed. This song uses its artist's label.");
  expect(services.save).toHaveBeenCalledWith(7, []);
});

it("says why a save failed and keeps the choice", async () => {
  await mount();
  fireEvent.change(screen.getByLabelText("Add a song label"), { target: { value: "mina" } });
  services.save.mockRejectedValue(new Error("Song not found"));
  fireEvent.click(saveButton());
  expect((await screen.findByRole("alert")).textContent).toBe("Song not found");
  expect(saveButton()).not.toBeDisabled();
});

it("reports a load failure", async () => {
  services.labels.mockRejectedValue(new Error("no labels"));
  services.rows.mockResolvedValue([]);
  render(<SongLabelsField songId={7} />);
  expect((await screen.findByRole("alert")).textContent).toBe("no labels");
});
