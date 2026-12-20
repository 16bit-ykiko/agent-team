import { deferred } from "./deferred";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { UiBuilds, uiUrl } from "../src/shell/UiBuilds";
import { resolveWsUrl } from "../src/state/connection";

const preview = {
  id: "1234abcd",
  label: "Feature",
  branch: "feat/demo",
  publishedAt: 1,
  buildId: "p",
};
const info = (buildId: string) =>
  Response.json({ current: { id: "production", buildId }, previews: [preview] });
const props = {
  open: false,
  close: vi.fn(),
  pendingWork: { current: vi.fn<() => "busy" | "draft" | null>(() => null) },
  build: { loaded: "a", current: "a" },
  activeWsId: "w",
};
const visible = (state: string) => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  fireEvent(document, new Event("visibilitychange"));
};
const tick = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("DEV", false);
  visible("visible");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(info("b"))),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.getElementById("ui-preview")?.remove();
});

it("uses sibling sockets and carries workspace IDs across targets", () => {
  const root = "https://host/80493545-prefix/";
  const nested = root + "preview/1234abcd/";
  expect(uiUrl(root + "?ws=old", preview.id, "a+b")).toBe(nested + "?ws=a%2Bb");
  expect(uiUrl(nested, "production", "a")).toBe(root + "?ws=a");
  expect(uiUrl(nested, "abcd1234", null)).toBe(root + "preview/abcd1234/");
  expect(resolveWsUrl(nested + "?ws=a")).toBe("wss://host/80493545-prefix/preview/1234abcd/ws");
  for (const port of [5173, 5174, 9800])
    expect(resolveWsUrl(`http://localhost:${port}/`)).toBe(`ws://localhost:${port}/ws`);
});

it("polls only when visible, coalesces refreshes and checks the picker immediately", async () => {
  visible("hidden");
  const first = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(first.promise);
  const view = render(<UiBuilds {...props} />);
  await tick(8000);
  expect(fetch).not.toHaveBeenCalled();
  visible("visible");
  fireEvent(window, new Event("online"));
  await tick(4000);
  expect(fetch).toHaveBeenCalledTimes(1);
  first.resolve(info("a"));
  await tick();
  view.rerender(<UiBuilds {...props} open />);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText("Active")).toBeTruthy();
  expect(screen.getByText("Uses live workspace data")).toBeTruthy();
  expect(screen.getByText(/feat\/demo/)).toBeTruthy();
  fireEvent(window, new Event("pageshow"));
  await tick();
  fireEvent.click(screen.getByLabelText("Refresh"));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("dismisses one build and protects manual reload after a failed lazy import", async () => {
  props.pendingWork.current.mockReturnValueOnce("draft").mockReturnValueOnce("busy");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  render(<UiBuilds {...props} />);
  await tick();
  fireEvent.click(screen.getByText("Reload"));
  expect(confirm).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByLabelText("Dismiss update"));
  await tick(4000);
  expect(screen.queryByText("Reload")).toBeNull();
  vi.mocked(fetch).mockResolvedValueOnce(info("c"));
  await tick(4000);
  fireEvent.click(screen.getByLabelText("Dismiss update"));
  fireEvent(window, new Event("vite:preloadError"));
  fireEvent.click(screen.getByText("Reload"));
  expect(alert).toHaveBeenCalledOnce();
});

it("enhances the native escape controls and releases them on unmount", async () => {
  document.body.insertAdjacentHTML(
    "afterbegin",
    '<nav id="ui-preview"><span></span><button>Reload</button><a href="../../">Exit</a></nav>',
  );
  const bar = document.getElementById("ui-preview")!;
  props.pendingWork.current.mockReturnValueOnce("busy").mockReturnValueOnce("busy");
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const view = render(<UiBuilds {...props} />);
  await tick();
  expect(screen.getByText("Updated")).toBeTruthy();
  fireEvent.click(screen.getByText("Reload"));
  fireEvent.click(screen.getByText("Exit"));
  expect(alert).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(bar.dataset.managed).toBeUndefined();
});

it("leaves development updates to Vite", async () => {
  vi.stubEnv("DEV", true);
  render(<UiBuilds {...props} />);
  await tick(8000);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a reconnect update when an earlier poll resolves late", async () => {
  const first = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(first.promise);
  const view = render(<UiBuilds {...props} />);
  view.rerender(<UiBuilds {...props} build={{ loaded: "a", current: "b" }} />);
  first.resolve(info("a"));
  await tick();
  expect(screen.getByText("Reload")).toBeTruthy();
});
