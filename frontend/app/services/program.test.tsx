import { afterEach, expect, it, vi } from "vitest";
import { activateScene, completeSceneCountdown } from "./program";
vi.mock("../utils/apiBaseUrl", () => ({
  getApiBaseUrl: () => "http://api.test",
  apiUrl: (path: string) => `http://api.test${path}`,
}));
const session = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("./session", () => ({
  getAppSession: async () => ({ token: session.token }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  session.token = undefined;
});
it("returns the authoritative Program state after TAKE", async () => {
  const state = { activeSceneId: 80, stagedSceneId: 20, stateVersion: 4 };
  const request = vi.fn(async () => new Response(JSON.stringify(state)));
  vi.stubGlobal("fetch", request);
  expect(await activateScene("show/test", 80, "cut")).toEqual(state);
  expect(request).toHaveBeenCalledWith(
    "http://api.test/program/show%2Ftest/activate",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ sceneId: 80, transitionId: "cut" }),
    }),
  );
});
it("rejects a failed TAKE with the backend error instead of reporting success", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "Scene is not assigned" }), {
          status: 400,
        }),
    ),
  );
  await expect(activateScene("main", 80)).rejects.toThrow(
    "Scene is not assigned",
  );
});
it("reports the HTTP failure when the response is not JSON", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("Unavailable", { status: 503 })),
  );
  await expect(activateScene("main", 80)).rejects.toThrow("HTTP 503");
});
it("asks the API to take the scene the countdown on air points to, without naming one", async () => {
  const state = { activeSceneId: 75, stagedSceneId: 11, stateVersion: 5 };
  const request = vi.fn(async () => new Response(JSON.stringify(state)));
  vi.stubGlobal("fetch", request);
  expect(await completeSceneCountdown("show/test")).toEqual(state);
  expect(request).toHaveBeenCalledWith(
    "http://api.test/program/show%2Ftest/countdown/complete",
    expect.objectContaining({ method: "POST" }),
  );
});
it("completes a countdown with the operator's sign-in on a page opened without a renderer key", async () => {
  // The console's Open Program Output: signed in, no #key. The API refused it before (401), so the scene never switched.
  session.token = "fictional-operator-token";
  const request = vi.fn(async (_input?: unknown, _init?: RequestInit) => new Response(JSON.stringify({ activeSceneId: 80 })));
  vi.stubGlobal("fetch", request);
  await completeSceneCountdown("main");
  const headers = new Headers(request.mock.calls[0][1]?.headers);
  expect(headers.get("Authorization")).toBe("Bearer fictional-operator-token");
  expect(headers.has("X-Renderer-Key")).toBe(false);
});
it("rejects a refused countdown with the backend error", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "No countdown on air" }), {
          status: 400,
        }),
    ),
  );
  await expect(completeSceneCountdown("main")).rejects.toThrow(
    "No countdown on air",
  );
});
it("reports the HTTP failure of a countdown when the response is not JSON", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("Unavailable", { status: 503 })),
  );
  await expect(completeSceneCountdown("main")).rejects.toThrow("HTTP 503");
});

it("reads and saves a program's branding marks", async () => {
  const marks = { callsign: "Fictional", subtitle: "FM", logos: [] };
  const request = vi.fn(async (_input?: unknown, _init?: RequestInit) => new Response(JSON.stringify(marks)));
  vi.stubGlobal("fetch", request);
  const { fetchProgramBranding, saveProgramBranding } = await import("./program");
  expect(await fetchProgramBranding("show/test")).toEqual(marks);
  expect(await saveProgramBranding("show/test", marks as never)).toEqual(marks);
  expect(request.mock.calls[1][1]).toMatchObject({ method: "PUT" });
});

it("refuses a branding read or save the API rejects", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
  const { fetchProgramBranding, saveProgramBranding } = await import("./program");
  await expect(fetchProgramBranding("show/test")).rejects.toThrow("HTTP 500");
  await expect(saveProgramBranding("show/test", {} as never)).rejects.toThrow("HTTP 500");
});
