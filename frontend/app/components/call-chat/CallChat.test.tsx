import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestChat } from "./GuestChat";
import { StudioChat } from "./StudioChat";
import { CallChatPanel } from "./CallChat";
import { sendFailure } from "./useChatPoll";
import type { ChatMessage } from "./CallChat";

// The call chat's two sides against a stand-in for the backend's chat routes.

const authFetch = vi.hoisted(() => vi.fn());
vi.mock("../../services/api", () => ({ authFetch }));
vi.mock("../../utils/apiBaseUrl", () => ({ apiUrl: (path: string) => `http://api.test${path}` }));

const message = (id: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  thread: "general",
  invitationId: null,
  author: "studio",
  authorId: null,
  authorName: "Studio",
  body: `message ${id}`,
  createdAt: "2026-11-29T12:00:00.000Z",
  ...over,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
const log = () => screen.getByRole("log").textContent;
const write = async (to: string, text: string) => {
  fireEvent.change(screen.getByRole("textbox", { name: `Message to ${to}` }), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send message" })); });
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  authFetch.mockReset();
});

describe("StudioChat", () => {
  const guests = [{ id: "g1", displayName: "Ada" }, { id: "g2", displayName: "Bo" }];
  const messages = [
    message(1),
    message(2, { author: "guest", authorId: "g1", authorName: "Ada", body: "hello all" }),
    message(3, { thread: "direct", invitationId: "g2", author: "guest", authorId: "g2", authorName: "Bo", body: "psst" }),
  ];

  it("shows general, keeps each guest's thread apart, counts unread and sends to the open one", async () => {
    authFetch.mockImplementation(async (path: string, init?: RequestInit) =>
      init?.method === "POST" ? json(message(9)) : json({ messages }),
    );
    render(<StudioChat programId="main show" guests={guests} canOperate />);
    await flush();
    expect(authFetch).toHaveBeenCalledWith("/webrtc/chat?programId=main%20show");
    expect(log()).toContain("You");
    expect(log()).toContain("hello all");
    expect(log()).not.toContain("psst");
    const bo = screen.getByRole("button", { name: /Bo/ });
    expect(bo.textContent).toContain("1");
    await act(async () => { fireEvent.click(bo); });
    expect(log()).toContain("psst");
    expect(screen.getByRole("button", { name: /Bo/ }).textContent).toBe("Bo");

    await write("Bo", "  go ahead  ");
    const [, init] = authFetch.mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(JSON.parse(init.body)).toEqual({ programId: "main show", invitationId: "g2", body: "go ahead" });
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Everyone/ })); });
    await write("Everyone", "all of you");
    const posts = authFetch.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(JSON.parse(posts.at(-1)![1].body).invitationId).toBeNull();
  });

  it("keeps the words and shows the refusal when a message is not taken", async () => {
    authFetch.mockImplementation(async (_path: string, init?: RequestInit) =>
      init?.method === "POST" ? json({ message: "Too many messages. Wait a moment." }, 429) : json({ messages: [] }),
    );
    render(<StudioChat programId="main" guests={[]} canOperate />);
    await flush();
    expect(log()).toBe("No messages yet.");
    await write("Everyone", "again");
    expect(screen.getByRole("alert").textContent).toBe("Too many messages. Wait a moment.");
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("again");
    authFetch.mockImplementation(async () => new Response("down", { status: 502 }));
    await write("Everyone", "once more");
    expect(screen.getByRole("alert").textContent).toBe("The message was not sent.");
  });

  it("says when it stops updating, keeping the last messages, and does not write without the permission", async () => {
    authFetch.mockResolvedValueOnce(json({ messages: [message(1)] }));
    render(<StudioChat programId="main" guests={[]} canOperate={false} />);
    await flush();
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("Your account can read the chat but not write in it.")).toBeTruthy();
    authFetch.mockResolvedValue(json({}, 500));
    await poll();
    expect(screen.getByText("The chat is not updating.")).toBeTruthy();
    expect(log()).toContain("message 1");
    authFetch.mockResolvedValue(json({ messages: [message(1), message(2)] }));
    await poll();
    expect(screen.queryByText("The chat is not updating.")).toBeNull();
    expect(log()).toContain("message 2");
  });

  it("shows nothing against a backend that has no chat", async () => {
    authFetch.mockResolvedValue(json({}, 404));
    const view = render(<StudioChat programId="main" guests={guests} canOperate />);
    await flush();
    expect(view.container.textContent).toBe("");
  });
});

describe("GuestChat", () => {
  const stub = (answer: () => Response, sent: Response = json(message(9))) => {
    const fetch = vi.fn(async (url: string) => (url.endsWith("/send") ? sent : answer()));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("gives a waiting guest the studio only, then both once admitted, on the session alone", async () => {
    let admitted = false;
    const fetch = stub(() =>
      json({
        you: "g1",
        general: admitted,
        messages: [message(1, { thread: "direct", invitationId: "g1", body: "one moment" })],
      }),
    );
    render(<GuestChat sessionToken="g1.session" />);
    await flush();
    expect(fetch).toHaveBeenCalledWith("http://api.test/webrtc/session/chat", expect.objectContaining({ body: JSON.stringify({ sessionToken: "g1.session" }) }));
    const conversations = () => within(screen.getByRole("group", { name: "Conversations" })).getAllByRole("button").map((b) => b.textContent);
    expect(conversations()).toEqual(["Studio"]);
    expect(log()).toContain("one moment");
    await write("Studio", "ready");
    expect(fetch).toHaveBeenCalledWith("http://api.test/webrtc/session/chat/send", expect.objectContaining({ body: JSON.stringify({ sessionToken: "g1.session", thread: "studio", body: "ready" }) }));

    admitted = true;
    await poll();
    expect(conversations()).toHaveLength(2);
    expect(conversations()[0]).toMatch(/^Everyone/);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Everyone/ })); });
    await write("Everyone", "hi all");
    expect(JSON.parse((fetch.mock.calls.filter(([url]) => String(url).endsWith("/send")).at(-1) as unknown as [string, RequestInit])[1].body as string).thread).toBe("general");
  });

  it("marks the guest's own messages and shows nothing without a chat", async () => {
    stub(() => json({ you: "g1", general: true, messages: [message(1, { author: "guest", authorId: "g1", authorName: "Ada", body: "mine" }), message(2, { author: "guest", authorId: "g2", authorName: "Bo", body: "theirs" })] }));
    const view = render(<GuestChat sessionToken="t" />);
    await flush();
    expect(log()).toContain("You");
    expect(log()).toContain("Bo");
    view.unmount();
    stub(() => json({}, 404));
    const absent = render(<GuestChat sessionToken="t" />);
    await flush();
    expect(absent.container.textContent).toBe("");
  });
});

describe("CallChatPanel", () => {
  const tab = { key: "general", label: "Everyone", invitationId: null };
  const panel = (onSend: () => Promise<void>, tabs = [tab], sendDisabled?: string) =>
    render(<CallChatPanel tone="guest" tabs={tabs} messages={[]} mine={() => false} onSend={onSend} sendDisabled={sendDisabled} />);
  const submit = () => act(async () => { fireEvent.submit(screen.getByRole("textbox").closest("form")!); });

  it("shows nothing with no conversation to show", () => {
    expect(panel(async () => {}, []).container.textContent).toBe("");
  });

  it("sends nothing blank, nothing while writing is off, and one message at a time", async () => {
    let finish!: () => void;
    const onSend = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const view = panel(onSend);
    await submit();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    await submit();
    await submit();
    expect(onSend).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    view.rerender(<CallChatPanel tone="guest" tabs={[tab]} messages={[]} mine={() => false} onSend={onSend} sendDisabled="Read only." />);
    await submit();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("says the message was not sent when the failure has no words", async () => {
    panel(() => Promise.reject("offline"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    await submit();
    expect(screen.getByRole("alert").textContent).toBe("The message was not sent.");
  });

  it("words a refusal that has no readable body", async () => {
    await expect(sendFailure(new Response("<html>", { status: 502 }))).resolves.toHaveProperty("message", "The message was not sent.");
  });
});

describe("the chat's polling and the guest's refusals", () => {
  it("keeps the newer list when an older read answers late, and stops reading once gone", async () => {
    const answers: Array<(response: Response) => void> = [];
    authFetch.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(json(message(9)))
        : new Promise<Response>((resolve) => answers.push(resolve)),
    );
    const view = render(<StudioChat programId="main" guests={[]} canOperate />);
    await act(async () => answers[0](json({ messages: [message(1)] })));
    await flush();
    // The timed read is still out when a send reads again and is answered first.
    await poll();
    await write("Everyone", "now");
    await act(async () => answers[2](json({ messages: [message(1), message(2)] })));
    await flush();
    await act(async () => answers[1](json({ messages: [message(1)] })));
    await flush();
    expect(log()).toContain("message 2");

    await poll();
    view.unmount();
    const asked = authFetch.mock.calls.length;
    await act(async () => answers.at(-1)!(json({ messages: [] })));
    await poll();
    expect(authFetch.mock.calls.length).toBe(asked);
  });

  it("shows the guest why a message was refused, and says when the chat stops updating", async () => {
    let down = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/send")) return json({ message: "Wait a moment." }, 429);
        return down ? json({}, 500) : json({ you: "g1", general: false, messages: [] });
      }),
    );
    render(<GuestChat sessionToken="t" />);
    await flush();
    await write("Studio", "hello");
    expect(screen.getByRole("alert").textContent).toBe("Wait a moment.");
    down = true;
    await poll();
    expect(screen.getByText("The chat is not updating.")).toBeTruthy();
  });
});
