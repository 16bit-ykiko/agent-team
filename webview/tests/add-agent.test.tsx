// A new agent: its model (ordered by backend, Claude and Cursor folded by
// default), and the reasoning effort the model takes.
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { AddAgentDialog } from "../src/workspace/dialogs";
import type { ModelOption } from "../src/state/useServer";

const models: ModelOption[] = [
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    backend: "claude",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    backend: "codex",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    defaultEffort: "medium",
  },
  {
    id: "cursor/gemini-4-argon",
    label: "Gemini 4 Argon",
    backend: "cursor",
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  { id: "cursor/composer-2.5", label: "Composer", backend: "cursor", effortLevels: [] },
  {
    id: "agy/gemini-4-carbon",
    label: "Gemini 4 Carbon",
    backend: "agy",
    effortLevels: ["low", "medium", "high"],
    effort: "high",
    defaultEffort: "medium",
  },
  {
    id: "agy/gemini-4-neon",
    label: "Gemini 4 Neon",
    backend: "agy",
    effortLevels: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
];

const dialog = (list = models) => {
  const onAdd = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <AddAgentDialog
      presets={[{ name: "Kisara", avatar: "k.jpg", color: "#D8A0D8" }]}
      models={list}
      accounts={[]}
      onClose={onClose}
      onAdd={onAdd}
    />,
  );
  const trigger = () => utils.getByRole("button", { name: "Model" });
  const openMenu = () => {
    if (trigger().getAttribute("aria-expanded") !== "true") fireEvent.click(trigger());
  };
  const toggleGroup = (backend: ModelOption["backend"]) => {
    openMenu();
    const head = utils.container.querySelector(
      `.model-picker-group[data-backend="${backend}"] .model-picker-group-head`,
    )!;
    fireEvent.click(head);
  };
  const pickModel = (id: string) => {
    openMenu();
    const opt = () =>
      utils.container.querySelector<HTMLButtonElement>(`.model-picker-option[data-model="${id}"]`);
    if (!opt()) {
      const backend = list.find((m) => m.id === id)!.backend;
      toggleGroup(backend);
    }
    fireEvent.click(opt()!);
  };
  const effort = () => utils.queryByLabelText("Reasoning effort") as HTMLSelectElement | null;
  const levels = () => [...effort()!.options].map((o) => o.textContent);
  return { ...utils, onAdd, onClose, trigger, openMenu, toggleGroup, pickModel, effort, levels };
};

describe("adding an agent", () => {
  it("defaults to agy first, orders agy → codex → claude → cursor, and folds claude and cursor", () => {
    const d = dialog();
    expect(d.trigger().textContent).toContain("Gemini 4 Carbon");
    d.openMenu();
    const groups = [...d.container.querySelectorAll(".model-picker-group")].map((g) => ({
      backend: g.getAttribute("data-backend"),
      label: g.querySelector(".model-picker-group-label")!.textContent,
      expanded: g.querySelector(".model-picker-group-head")!.getAttribute("aria-expanded"),
      options: [...g.querySelectorAll(".model-picker-option")].map((o) =>
        o.getAttribute("data-model"),
      ),
    }));
    expect(groups).toEqual([
      {
        backend: "agy",
        label: "Antigravity",
        expanded: "true",
        options: ["agy/gemini-4-carbon", "agy/gemini-4-neon"],
      },
      {
        backend: "codex",
        label: "Codex",
        expanded: "true",
        options: ["gpt-6.3-astra"],
      },
      {
        backend: "claude",
        label: "Claude",
        expanded: "false",
        options: [],
      },
      {
        backend: "cursor",
        label: "Cursor",
        expanded: "false",
        options: [],
      },
    ]);

    d.toggleGroup("claude");
    expect(
      d.container.querySelector('.model-picker-option[data-model="claude-opus-5-5"]'),
    ).not.toBeNull();
    d.toggleGroup("agy");
    expect(
      d.container.querySelector('.model-picker-option[data-model="agy/gemini-4-carbon"]'),
    ).toBeNull();
  });

  it("offers the effort levels of the model chosen, its default first", () => {
    const d = dialog();
    expect(d.levels()).toEqual(["default (high)", "low", "medium", "high"]);
    d.pickModel("gpt-6.3-astra");
    expect(d.levels()).toEqual([
      "default (medium)",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent",
    ]);
    d.pickModel("claude-opus-5-5");
    expect(d.levels()).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
    d.pickModel("cursor/gemini-4-argon");
    expect(d.levels()).toEqual(["default (medium)", "low", "medium", "high"]);
    d.pickModel("cursor/composer-2.5");
    expect(d.effort()).toBeNull();
  });

  it("adds it at the effort chosen, kept across models that have it", () => {
    const d = dialog();
    fireEvent.change(d.effort()!, { target: { value: "high" } });
    d.pickModel("cursor/gemini-4-argon");
    expect(d.effort()!.value).toBe("high");
    d.pickModel("gpt-6.3-astra");
    expect(d.levels()).toEqual([
      "default (medium)",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent",
    ]);
    d.pickModel("claude-opus-5-5");
    fireEvent.change(d.effort()!, { target: { value: "max" } });
    // Gemini has no max: back to its default.
    d.pickModel("cursor/gemini-4-argon");
    expect(d.effort()!.value).toBe("");
    fireEvent.change(d.effort()!, { target: { value: "low" } });
    fireEvent.click(d.getByText("Add"));
    expect(d.onAdd).toHaveBeenCalledWith(
      "Kisara",
      "cursor/gemini-4-argon",
      "k.jpg",
      "#D8A0D8",
      undefined,
      "low",
    );
  });

  it("closes the model menu before closing the dialog on Escape", () => {
    const d = dialog();
    d.openMenu();
    expect(d.container.querySelector(".model-picker-menu")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(d.container.querySelector(".model-picker-menu")).toBeNull();
    expect(d.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes only the model menu when clicking another field or the backdrop while open", () => {
    const d = dialog();
    d.openMenu();
    const preset = d.container.querySelector(".preset-item")!;
    fireEvent.mouseDown(preset);
    expect(d.container.querySelector(".model-picker-menu")).toBeNull();
    // Even if a click bubbles to the overlay after a mousedown inside the dialog,
    // the dialog stays open.
    const overlay = d.container.querySelector(".dialog-overlay")!;
    fireEvent.click(overlay);
    expect(d.onClose).not.toHaveBeenCalled();

    // Clicking the backdrop while the model menu is open closes the menu first.
    d.openMenu();
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(d.container.querySelector(".model-picker-menu")).toBeNull();
    expect(d.onClose).not.toHaveBeenCalled();

    // A second backdrop click dismisses the dialog.
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(d.onClose).toHaveBeenCalledTimes(1);
  });

  it("restores focus to the trigger after option selection or Escape from inside the menu", () => {
    const d = dialog();
    d.openMenu();
    const opt = d.container.querySelector<HTMLButtonElement>(
      '.model-picker-option[data-model="agy/gemini-4-neon"]',
    )!;
    opt.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(d.trigger());

    d.openMenu();
    const opt2 = d.container.querySelector<HTMLButtonElement>(
      '.model-picker-option[data-model="agy/gemini-4-neon"]',
    )!;
    opt2.focus();
    fireEvent.click(opt2);
    expect(document.activeElement).toBe(d.trigger());
  });

  it("repositions and scrolls the selected option into view on arrow changes, capped to viewport space", () => {
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 200 });
    const scrollIntoView = vi.fn();
    const origScrollDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    try {
      const d = dialog();
      let top = 100;
      vi.spyOn(d.trigger(), "getBoundingClientRect").mockImplementation(() => ({
        left: 20,
        top,
        bottom: top + 36,
        right: 320,
        width: 300,
        height: 36,
        x: 20,
        y: top,
        toJSON: () => {},
      }));
      d.openMenu();
      const menu = () => d.container.querySelector<HTMLElement>(".model-picker-menu")!;
      // Short viewport: 88px above - 4px gap = 84px max, never forced up to 140px.
      expect(parseInt(menu().style.maxHeight, 10)).toBeLessThanOrEqual(84);

      // Simulate dialog recentering after ArrowDown changes model (e.g. Effort hides/shows).
      top = 120;
      scrollIntoView.mockClear();
      fireEvent.keyDown(d.trigger(), { key: "ArrowDown" });
      expect(menu().style.bottom).toBe(`${200 - 120 + 4}px`);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      if (origScrollDesc) {
        Object.defineProperty(Element.prototype, "scrollIntoView", origScrollDesc);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    }
  });

  it("leaves the effort to the model when none is chosen", () => {
    const d = dialog();
    fireEvent.click(d.getByText("Add"));
    expect(d.onAdd.mock.calls[0][1]).toBe("agy/gemini-4-carbon");
    expect(d.onAdd.mock.calls[0][5]).toBeUndefined();
  });
});
