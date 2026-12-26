import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { StreamTargets } from "./StreamTargets";

const youtube = { id: "youtube", displayName: "YouTube", service: "youtube", enabled: false };
const twitch = { id: "twitch", displayName: "Twitch", service: "twitch", enabled: true };

function reply(body: unknown, ok = true) {
  return Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) } as Response);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Unit: fetch is stubbed; no backend, database or network is used.
it("lists the saved destinations with the ones the program streams to, and switches one on", async () => {
  const fetchMock = vi.fn((url: string, init?: RequestInit) =>
    init?.method === "PUT"
      ? reply({ targets: [{ ...youtube, enabled: true }, twitch] })
      : reply({ targets: [youtube, twitch] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  render(
    <MemoryRouter>
      <StreamTargets programId="main" />
    </MemoryRouter>,
  );
  const box = await screen.findByLabelText("Stream main to YouTube");
  expect(box).not.toBeChecked();
  expect(screen.getByLabelText("Stream main to Twitch")).toBeChecked();
  fireEvent.click(box);
  await waitFor(() => expect(screen.getByLabelText("Stream main to YouTube")).toBeChecked());
  const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
  expect(String(put[0])).toContain("/program/main/stream-targets/youtube");
  expect(put[1]?.body).toBe(JSON.stringify({ enabled: true }));
});

it("says so when nothing is saved, when loading fails and when a switch fails", async () => {
  vi.stubGlobal("fetch", vi.fn(() => reply({ targets: [] })));
  const first = render(
    <MemoryRouter>
      <StreamTargets programId="main" />
    </MemoryRouter>,
  );
  expect(await screen.findByText("No destinations saved yet.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Add or change keys" })).toHaveAttribute("href", "/broadcasts");
  first.unmount();

  vi.stubGlobal("fetch", vi.fn(() => reply({}, false)));
  const second = render(
    <MemoryRouter>
      <StreamTargets programId="main" />
    </MemoryRouter>,
  );
  expect(await screen.findByText("Destinations could not be loaded.")).toBeInTheDocument();
  second.unmount();

  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => (init?.method === "PUT" ? reply({}, false) : reply({ targets: [youtube] }))),
  );
  render(
    <MemoryRouter>
      <StreamTargets programId="main" />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByLabelText("Stream main to YouTube"));
  expect(await screen.findByText("YouTube could not be saved.")).toBeInTheDocument();
});

it("offers Reconnect only on a destination the program streams to, and posts it", async () => {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => reply({ targets: [youtube, twitch] }));
  vi.stubGlobal("fetch", fetchMock);
  render(
    <MemoryRouter>
      <StreamTargets programId="main" />
    </MemoryRouter>,
  );
  await screen.findByLabelText("Stream main to Twitch");
  const buttons = screen.getAllByRole("button", { name: "Reconnect" });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(String(post[0])).toContain("/program/main/stream-targets/twitch/reconnect");
});
