import { deferred } from "./deferred";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  UiBuilds,
  uiUrl,
  useUiBuilds,
  type AutoReloadGuards,
  type PreviewTarget,
} from "../src/shell/UiBuilds";
import {
  PreviewHeaderControl,
  PreviewsList,
  previewDisplayMeta,
} from "../src/shell/PreviewControl";
import { AUTO_RELOAD, type Project, type Workspace } from "../src/state/useServer";
import { resolveWsUrl } from "../src/state/connection";

const preview: PreviewTarget = {
  id: "1234abcd",
  label: "agent-team-demo",
  branch: "feat/demo",
  publishedAt: 1,
  buildId: "p",
  workspaceIds: ["w1"],
};

const prodInfo = (buildId: string, previews: PreviewTarget[] = [preview]) =>
  Response.json({
    productionBuildId: buildId,
    current: { id: "production", buildId },
    previews,
  });

const previewInfo = (
  buildId: string,
  productionBuildId = "prod",
  previews: PreviewTarget[] = [{ ...preview, buildId }],
) =>
  Response.json({
    productionBuildId,
    current: { id: preview.id, buildId },
    previews,
  });

const visible = (state: string) => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  fireEvent(document, new Event("visibilitychange"));
};

const tick = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

function defaultGuards(over: Partial<AutoReloadGuards> = {}): AutoReloadGuards {
  return {
    connected: true,
    pickMode: false,
    boxArmed: false,
    isPaintingRef: { current: false },
    hasOpenOverlay: false,
    hasActiveSearch: false,
    hasActiveJump: false,
    messagesContainerRef: { current: null },
    ...over,
  };
}

function TestShell({
  build = { loaded: "a", current: "a", initSeq: 0 },
  pendingWork = { current: () => null as "busy" | "draft" | null },
  activeWsId = "w",
  popoverOpen = false,
  guards = defaultGuards(),
  reloadFn,
  assignFn,
}: {
  build?: { loaded: string; current: string; initSeq: number };
  pendingWork?: { current: () => "busy" | "draft" | null };
  activeWsId?: string | null;
  popoverOpen?: boolean;
  guards?: AutoReloadGuards;
  reloadFn?: () => void;
  assignFn?: (url: string) => void;
}) {
  const builds = useUiBuilds({
    build,
    pendingWork,
    activeWsId,
    popoverOpen,
    guards,
    reloadFn,
    assignFn,
  });
  return (
    <div>
      <UiBuilds builds={builds} />
      <PreviewHeaderControl builds={builds} switcherOpen={popoverOpen} onOpenSwitcher={() => {}} />
      {popoverOpen && (
        <PreviewsList builds={builds} workspaces={[]} projects={[]} onClose={() => {}} />
      )}
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("DEV", false);
  sessionStorage.clear();
  visible("visible");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(prodInfo("b"))),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  sessionStorage.clear();
  document.getElementById("ui-preview")?.remove();
  delete document.documentElement.dataset.uiReady;
  history.replaceState(null, "", "/");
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

it("polls only when visible, coalesces refreshes, and checks the switcher immediately", async () => {
  visible("hidden");
  const first = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(first.promise);
  const view = render(<TestShell />);
  await tick(8000);
  expect(fetch).not.toHaveBeenCalled();
  visible("visible");
  fireEvent(window, new Event("online"));
  await tick(4000);
  expect(fetch).toHaveBeenCalledTimes(1);
  first.resolve(prodInfo("a"));
  await tick();
  view.rerender(<TestShell popoverOpen />);
  await tick();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Changes use live workspace data.")).toBeTruthy();
  expect(screen.getByText(/feat\/demo/)).toBeTruthy();
  fireEvent(window, new Event("pageshow"));
  await tick();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("dismisses one production build and protects manual reload after a failed lazy import", async () => {
  const pending = vi
    .fn<() => "busy" | "draft" | null>()
    .mockReturnValueOnce("draft")
    .mockReturnValueOnce("busy");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  render(<TestShell pendingWork={{ current: pending }} />);
  await tick();
  fireEvent.click(screen.getByText("Reload"));
  expect(confirm).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByLabelText("Dismiss update"));
  await tick(4000);
  expect(screen.queryByText("Reload")).toBeNull();
  vi.mocked(fetch).mockResolvedValueOnce(prodInfo("c"));
  await tick(4000);
  fireEvent.click(screen.getByLabelText("Dismiss update"));
  fireEvent(window, new Event("vite:preloadError"));
  fireEvent.click(screen.getByText("Reload"));
  expect(alert).toHaveBeenCalledOnce();
});

it("signals ui:ready on mount, enhances legacy escape controls, and releases them on unmount", async () => {
  const ready = vi.fn();
  window.addEventListener("ui:ready", ready);
  document.body.insertAdjacentHTML(
    "afterbegin",
    '<nav id="ui-preview"><span></span><button>Reload</button><a href="../../">Exit</a></nav>',
  );
  const bar = document.getElementById("ui-preview")!;
  const pending = vi.fn<() => "busy" | "draft" | null>().mockReturnValue("busy");
  const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const view = render(<TestShell pendingWork={{ current: pending }} />);
  await tick();
  expect(ready).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.uiReady).toBe("1");
  expect(screen.getByText("Updated")).toBeTruthy();
  fireEvent.click(screen.getByText("Reload"));
  fireEvent.click(screen.getByText("Exit"));
  expect(alert).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(bar.dataset.managed).toBeUndefined();
  window.removeEventListener("ui:ready", ready);
});

it("leaves development updates to Vite", async () => {
  vi.stubEnv("DEV", true);
  render(<TestShell />);
  await tick(8000);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a reconnect update when an earlier poll resolves late", async () => {
  const first = deferred<Response>();
  vi.mocked(fetch).mockReturnValueOnce(first.promise);
  const pending = { current: () => "draft" as const };
  const view = render(<TestShell pendingWork={pending} />);
  view.rerender(
    <TestShell build={{ loaded: "a", current: "b", initSeq: 1 }} pendingWork={pending} />,
  );
  first.resolve(prodInfo("a"));
  await tick();
  expect(screen.getByText("Reload")).toBeTruthy();
});

describe("preview idle auto-reload policy", () => {
  beforeEach(() => {
    history.replaceState(null, "", "/preview/1234abcd/");
  });

  it("auto-reloads after 1s stability when idle, sets attendance flag, and guards against reload loops", async () => {
    const reload = vi.fn();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(previewInfo("b")));
    const view = render(<TestShell reloadFn={reload} />);
    await tick(500);
    expect(reload).not.toHaveBeenCalled();
    await tick(600);
    expect(reload).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");

    // Remounting with the same old loaded build "a" when server still reports "b" must NOT loop!
    view.unmount();
    reload.mockClear();
    render(<TestShell popoverOpen={false} reloadFn={reload} />);
    await tick(3000);
    expect(reload).not.toHaveBeenCalled();
    // Amber dot appears in header split control so user can manually reload.
    expect(screen.getByLabelText("Update ready")).toBeTruthy();
  });

  it("defers auto-reload during pending work, highlighter pick/box/paint, scroll-up, overlay, or recent interaction", async () => {
    const reload = vi.fn();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(previewInfo("b")));
    const pending = { current: () => "draft" as "busy" | "draft" | null };

    const view = render(<TestShell pendingWork={pending} reloadFn={reload} popoverOpen />);
    await tick(2500);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText("Waiting for your draft.")).toBeTruthy();

    // Clear draft, but pickMode is active -> still deferred!
    pending.current = () => null;
    view.rerender(
      <TestShell
        pendingWork={pending}
        guards={defaultGuards({ pickMode: true })}
        reloadFn={reload}
        popoverOpen
      />,
    );
    await tick(2500);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText("Waiting while annotating.")).toBeTruthy();

    // Box armed -> still deferred!
    view.rerender(
      <TestShell
        pendingWork={pending}
        guards={defaultGuards({ boxArmed: true })}
        reloadFn={reload}
        popoverOpen
      />,
    );
    await tick(2500);
    expect(reload).not.toHaveBeenCalled();

    // Scrolled up in transcript -> still deferred!
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 200, configurable: true });
    view.rerender(
      <TestShell
        pendingWork={pending}
        guards={defaultGuards({ messagesContainerRef: { current: scroller } })}
        reloadFn={reload}
      />,
    );
    await tick(2500);
    expect(reload).not.toHaveBeenCalled();

    // Scroll back to bottom and wait -> now reloads cleanly!
    Object.defineProperty(scroller, "scrollTop", { value: 1500, configurable: true });
    view.rerender(
      <TestShell
        pendingWork={pending}
        guards={defaultGuards({ messagesContainerRef: { current: scroller } })}
        reloadFn={reload}
      />,
    );
    await tick(1200);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("falls back to manual reload if sessionStorage throws and avoids false dots when unchanged", async () => {
    const reload = vi.fn();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(previewInfo("a")));
    const view = render(<TestShell popoverOpen={false} reloadFn={reload} />);
    await tick(3000);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Update ready")).toBeNull();

    vi.mocked(fetch).mockImplementation(() => Promise.resolve(previewInfo("b")));
    await tick(4000);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Update ready")).toBeTruthy();
    view.unmount();
  });

  it("re-verifies preview existence after returning from hidden before auto-reloading", async () => {
    const reload = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(previewInfo("b"));
    render(<TestShell reloadFn={reload} />);
    await tick(200);
    visible("hidden");
    await tick(2000);
    const pendingCheck = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pendingCheck.promise);
    visible("visible");
    await tick(500);
    expect(reload).not.toHaveBeenCalled();
    pendingCheck.resolve(new Response("gone", { status: 404 }));
    await tick(2000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps auto-reload paused across multi-touch until all pointers release", async () => {
    const reload = vi.fn();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(previewInfo("b")));
    render(<TestShell reloadFn={reload} />);
    await tick(200);
    fireEvent(window, new PointerEvent("pointerdown", { pointerId: 1 }));
    fireEvent(window, new PointerEvent("pointerdown", { pointerId: 2 }));
    fireEvent(window, new PointerEvent("pointerup", { pointerId: 1 }));
    await tick(3000);
    expect(reload).not.toHaveBeenCalled();
    fireEvent(window, new PointerEvent("pointerup", { pointerId: 2 }));
    await tick(2500);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("ignores stale 404 poll errors after a newer WS init and preserves metadata on production match", async () => {
    const reload = vi.fn();
    const stalePoll = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(stalePoll.promise);
    const view = render(<TestShell popoverOpen reloadFn={reload} />);
    view.rerender(
      <TestShell build={{ loaded: "a", current: "c", initSeq: 1 }} popoverOpen reloadFn={reload} />,
    );
    stalePoll.resolve(new Response("gone", { status: 404 }));
    await tick(200);
    expect(screen.queryByText("Preview removed")).toBeNull();

    // Production match retains current metadata (branch) and suppresses auto-reload.
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        Response.json({
          productionBuildId: "b",
          current: {
            id: preview.id,
            label: "agent-team-demo",
            branch: "feat/demo",
            publishedAt: 1,
            buildId: "b",
            workspaceIds: ["w1"],
          },
          previews: [],
        }),
      ),
    );
    view.rerender(
      <TestShell build={{ loaded: "a", current: "a", initSeq: 1 }} popoverOpen reloadFn={reload} />,
    );
    await tick(4000);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText("Latest build matches production.")).toBeTruthy();
    expect(screen.getByText(/feat\/demo/)).toBeTruthy();
  });

  it("surfaces preview removal and production-match state cleanly", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("not found", { status: 404 }));
    const view = render(<TestShell popoverOpen />);
    await tick();
    expect(screen.getByText("Preview removed")).toBeTruthy();

    vi.mocked(fetch).mockResolvedValueOnce(previewInfo("a", "a"));
    view.rerender(<TestShell build={{ loaded: "a", current: "a", initSeq: 0 }} popoverOpen />);
    await tick(4000);
    expect(screen.getByText("Latest build matches production.")).toBeTruthy();
  });
});

describe("previewDisplayMeta naming priority", () => {
  const ws = (id: string, name: string, project = "agent-team"): Workspace => ({
    id,
    name,
    project,
    hostId: "local",
    cwd: "/tmp",
    agents: [],
    messages: [],
    createdAt: 1,
  });

  it("prioritizes unique session name, then shared branch, then project+branch, then branch/label", () => {
    const projects: Project[] = [
      {
        id: "p1",
        name: "agent-team",
        root: "/tmp/agent-team",
        leadWorkspaceId: "lead",
        createdAt: 1,
        objectives: [],
      },
    ];
    expect(previewDisplayMeta(preview, [ws("w1", "Neon Phase A")], projects)).toEqual({
      title: "Neon Phase A",
      detail: "feat/demo",
    });
    expect(
      previewDisplayMeta(
        { ...preview, workspaceIds: ["w1", "w2"] },
        [ws("w1", "A"), ws("w2", "B")],
        projects,
      ),
    ).toEqual({
      title: "feat/demo",
      detail: "agent-team · 2 sessions",
    });
    expect(previewDisplayMeta({ ...preview, workspaceIds: [] }, [], projects)).toEqual({
      title: "feat/demo",
      detail: "agent-team-demo",
    });
    expect(
      previewDisplayMeta({ ...preview, branch: "HEAD", workspaceIds: [] }, [], projects),
    ).toEqual({
      title: "agent-team-demo",
      detail: "",
    });
  });
});
