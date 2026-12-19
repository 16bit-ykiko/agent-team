import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { FakeSocket, openWorkspaces } from "./fakeSocket";

const loads = vi.hoisted(() => ({ files: vi.fn(), board: vi.fn() }));
vi.mock("../src/panels/FilesPanel", () => {
  loads.files();
  throw new Error("Files chunk unavailable");
});
vi.mock("../src/project/BoardPage", () => {
  loads.board();
  throw new Error("Board chunk unavailable");
});

afterEach(() => vi.unstubAllGlobals());

it("loads views on demand and keeps the chat usable when either chunk fails", async () => {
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
  expect(loads.files).not.toHaveBeenCalled();
  expect(loads.board).not.toHaveBeenCalled();
  const rail = (label: string) =>
    fireEvent.click(document.querySelector('.side-rail [aria-label="' + label + '"]')!);
  rail("Files");
  expect(document.querySelector(".side-panel-close")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("Loading Files");
  await act(() => vi.dynamicImportSettled());
  expect(loads.files).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("Reload page");
  fireEvent.click(document.querySelector(".side-panel-close")!);
  expect(loads.board).not.toHaveBeenCalled();
  rail("Objectives of repo");
  expect(screen.getByRole("status").textContent).toContain("Loading objectives");
  expect(screen.getByRole("button", { name: "Close" })).toBe(document.activeElement);
  screen.getByRole("button", { name: "Close" }).blur();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  rail("Objectives of repo");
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
