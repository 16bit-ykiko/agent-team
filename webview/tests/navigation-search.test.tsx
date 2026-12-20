import { afterEach, beforeEach, it, vi, expect } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import { FakeSocket, message, openWorkspaces } from "./fakeSocket";

const click = (selector: string) => fireEvent.click(document.querySelector(selector)!);
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const query = (value: string) => {
  if (!document.querySelector(".search-bar input")) {
    fireEvent.click(document.querySelector('[aria-label="Search messages"]')!);
  }
  fireEvent.change(document.querySelector(".search-bar input")!, { target: { value } });
  wait(201);
};
const hits = (query: string, workspaceId = "beta", messageId = "m42") => ({
  type: "search_results",
  query,
  hits: [{ workspaceId, workspaceName: workspaceId, messageId, timestamp: 1, snippet: query }],
});
function boot() {
  render(<App />);
  return openWorkspaces();
}
beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ignores late search replies and closes the mobile drawer when jumping", () => {
  const socket = boot();
  click(".mobile-menu-btn");
  query("old");
  query("latest");
  expect(
    socket
      .frames()
      .filter((f) => f.type === "search")
      .map((f) => f.query),
  ).toEqual(["old", "latest"]);
  socket.receive(hits("latest"));
  socket.receive(hits("old", "alpha"));
  expect(document.querySelector(".search-result-snippet")?.textContent).toBe("latest");
  expect(document.querySelector(".sidebar-open")).not.toBeNull();
  click(".search-result-item");
  expect(document.querySelector(".sidebar-open")).toBeNull();
  expect(document.querySelector(".sidebar-overlay.closing")).not.toBeNull();
  expect(document.querySelector(".panel-title")?.textContent).toContain("beta");
  socket.receive({
    type: "workspace_messages",
    workspaceId: "beta",
    messages: [message(42)],
    hasMore: false,
  });
  expect(document.querySelector("#msg-m42.message-highlight")).not.toBeNull();
  wait(410);
  expect(document.querySelector(".sidebar-overlay")).toBeNull();
});
it("retries the current search on reconnect", () => {
  const socket = boot();
  query("lost");
  act(() => socket.drop());
  wait(2001);
  const next = FakeSocket.instances.at(-1)!;
  act(() => next.open());
  wait(201);
  expect(next.frames()).toContainEqual({ type: "search", query: "lost" });
  next.receive(hits("lost"));
  expect(document.querySelector(".search-result-snippet")?.textContent).toBe("lost");
});
it("retains the latest directory suggestions when a previous prefix replies late", () => {
  const socket = boot();
  click('[title="New workspace"]');
  const input = document.querySelector<HTMLInputElement>(".path-field input")!;
  for (const value of ["/a", "/ab"]) {
    fireEvent.change(input, { target: { value } });
    wait(121);
  }
  expect(
    socket
      .frames()
      .filter((f) => f.type === "list_dirs")
      .map((f) => f.prefix),
  ).toEqual(["/a", "/ab"]);
  socket.receive({ type: "dirs", prefix: "/ab", dirs: ["/abc/", "/abd/"] });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  socket.receive({ type: "dirs", prefix: "/a", dirs: ["/a/"] });
  expect(document.querySelector(".dir-suggest-item.active")?.textContent).toBe("/abd/");
  socket.receive({ type: "dirs", prefix: "/ab", dirs: ["/abc/"] });
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("/abc/");
});
it("distinguishes the page limit from an exhausted history", () => {
  const socket = boot();
  query("old");
  socket.receive(hits("old", "alpha", "gone"));
  click(".search-result-item");
  for (let before = 20; before > 10; before--) {
    socket.receive({
      type: "workspace_messages",
      workspaceId: "alpha",
      before,
      messages: [message(before - 1)],
      hasMore: true,
    });
  }
  expect(document.querySelector(".info-toast")?.textContent).toMatch(/10-page search limit/);
  expect(document.querySelector(".info-toast")?.textContent).not.toContain(
    "no longer in the history",
  );
  query("missing");
  socket.receive(hits("missing", "alpha", "gone"));
  click(".search-result-item");
  socket.receive({
    type: "workspace_messages",
    workspaceId: "alpha",
    before: 10,
    messages: [],
    hasMore: false,
  });
  expect(document.querySelector(".info-toast")?.textContent).toContain("no longer in the history");
});
it("follows a workspace URL and its history without dropping other parameters", () => {
  history.replaceState(null, "", "/?ws=beta&tab=x");
  boot();
  expect(document.querySelector(".panel-title")?.textContent).toContain("beta");
  fireEvent.click(
    [...document.querySelectorAll(".task-name-text")].find(
      (el) => el.firstChild?.textContent === "alpha",
    )!,
  );
  expect(location.search).toBe("?ws=alpha&tab=x");
  history.replaceState(null, "", "/?ws=beta&tab=x");
  fireEvent(window, new PopStateEvent("popstate"));
  expect(document.querySelector(".panel-title")?.textContent).toContain("beta");
});
it("updates the workspace URL after the selected workspace is deleted", () => {
  history.replaceState(null, "", "/?ws=beta&tab=x");
  const socket = boot();
  socket.receive({ type: "workspace_deleted", workspaceId: "beta" });
  expect(document.querySelector(".panel-title")?.textContent).toContain("alpha");
  expect(location.search).toBe("?ws=alpha&tab=x");
});
it("waits for a cached workspace to resync before declaring a search miss", () => {
  const socket = boot();
  socket.receive({
    type: "workspace_messages",
    workspaceId: "beta",
    messages: [message(41)],
    hasMore: false,
  });
  query("latest");
  socket.receive(hits("latest"));
  click(".search-result-item");
  socket.receive({
    type: "workspace_messages",
    workspaceId: "beta",
    messages: [message(41), message(42)],
    hasMore: false,
  });
  expect(document.querySelector(".info-toast")).toBeNull();
  expect(document.querySelector("#msg-m42.message-highlight")).not.toBeNull();
});
it("does not count a latest page resync as a second older page", () => {
  const socket = boot();
  const page = {
    type: "workspace_messages",
    workspaceId: "beta",
    messages: [message(41)],
    hasMore: true,
  };
  socket.receive(page);
  query("ancient");
  socket.receive(hits("ancient", "beta", "ancient"));
  click(".search-result-item");
  socket.receive(page);
  expect(socket.frames().filter((f) => f.type === "load_messages" && f.before === 41)).toHaveLength(
    1,
  );
});
it("keeps the most recent highlight for its full duration", () => {
  const socket = boot();
  query("first");
  socket.receive(hits("first", "alpha", "m20"));
  click(".search-result-item");
  wait(1750);
  query("second");
  socket.receive(hits("second", "alpha", "m21"));
  click(".search-result-item");
  wait(200);
  expect(document.querySelector("#msg-m21.message-highlight")).not.toBeNull();
});
it("waits for resync even when a cached workspace contains the hit", () => {
  const socket = boot();
  const page = {
    type: "workspace_messages",
    workspaceId: "beta",
    messages: [message(42)],
    hasMore: false,
  };
  socket.receive(page);
  query("latest");
  socket.receive(hits("latest"));
  click(".search-result-item");
  expect(document.querySelector("#msg-m42.message-highlight")).toBeNull();
  socket.receive({ ...page, messages: [message(43)] });
  expect(document.querySelector(".info-toast")?.textContent).toContain("no longer in the history");
});
it("resyncs the current page when disconnect and reconnect are batched", () => {
  const socket = boot();
  act(() => {
    socket.drop();
    fireEvent(window, new Event("online"));
    openWorkspaces();
  });
  const replacement = FakeSocket.instances.at(-1)!;
  expect(replacement).not.toBe(socket);
  expect(replacement.frames().filter((f) => f.type === "load_messages")).toMatchObject([
    { workspaceId: "alpha" },
  ]);
});
