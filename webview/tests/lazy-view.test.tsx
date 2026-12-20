import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { FakeSocket, openWorkspaces } from "./fakeSocket";

const loads = vi.hoisted(() => ({ explorer: vi.fn(), editor: vi.fn(), board: vi.fn() }));
vi.mock("../src/workbench/ExplorerView", () => {
  loads.explorer();
  throw new Error("Explorer chunk unavailable");
});
vi.mock("../src/workbench/EditorStage", () => {
  loads.editor();
  throw new Error("Editor chunk unavailable");
});
vi.mock("../src/project/BoardPage", () => {
  loads.board();
  throw new Error("Board chunk unavailable");
});

afterEach(() => vi.unstubAllGlobals());

it("loads workbench and board views on demand and keeps the chat usable when any chunk fails", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ error: "not found" }, { status: 404 }))),
  );
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
  const caught = vi.fn();
  render(<App />, { onCaughtError: caught });
  const sock = openWorkspaces();
  sock.receive({
    type: "project_updated",
    project: { id: "p", name: "repo", root: "/repo", objectives: [], leadWorkspaceId: "alpha" },
  });
  sock.receive({
    type: "workspace_updated",
    workspace: {
      id: "alpha",
      name: "alpha",
      project: "repo",
      cwd: "/repo",
      projectLink: { projectId: "p", role: "lead" },
      agents: [],
    },
  });
  const input = document.querySelector("textarea")!;
  fireEvent.change(input, { target: { value: "draft" } });
  // Chat-only boot loads zero workbench or board chunks (inline sections default collapsed).
  expect(loads.explorer).not.toHaveBeenCalled();
  expect(loads.editor).not.toHaveBeenCalled();
  expect(loads.board).not.toHaveBeenCalled();

  fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
  expect(screen.getByRole("status").textContent).toContain("Loading Explorer");
  await act(() => vi.dynamicImportSettled());
  expect(loads.explorer).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("Reload page");
  // Collapse Files pane again.
  fireEvent.click(document.querySelector(".sidebar-files-pane .sidebar-pane-toggle")!);
  expect(loads.board).not.toHaveBeenCalled();

  const boardBtn = () => document.querySelector('.ws-board-btn[aria-label="Objectives of repo"]')!;
  fireEvent.click(boardBtn());
  expect(screen.getByRole("status").textContent).toContain("Loading objectives");
  expect(screen.getByRole("button", { name: "Close" })).toBe(document.activeElement);
  screen.getByRole("button", { name: "Close" }).blur();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(boardBtn());
  await act(() => vi.dynamicImportSettled());
  expect(loads.board).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("Reload page");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  expect(caught).toHaveBeenCalledTimes(2);
  expect(document.querySelector("textarea")).toBe(input);
  expect(input.value).toBe("draft");
  expect(document.querySelector("#msg-m20")).toBeTruthy();
});
