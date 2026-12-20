import { FakeSocket } from "./fakeSocket";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import {
  applyTextHighlight,
  formatPicksMessage,
  movePick,
  recolorPick,
  type PickItem,
} from "../src/chat/multiSelect";
import type { AgentInfo, Message } from "../src/state/useServer";

const mermaidMock = vi.hoisted(() => ({
  render: vi.fn((src: string) =>
    Promise.resolve(`<svg viewBox="0 0 200 100" data-mermaid="ok"><text>${src}</text></svg>`),
  ),
  cache: new Map<string, string>(),
}));

vi.mock("../src/chat/mermaidRenderer", () => ({
  cachedMermaidSvg: (src: string) => mermaidMock.cache.get(src),
  clearMermaidCache: () => mermaidMock.cache.clear(),
  renderMermaid: async (src: string) => {
    const svg = await mermaidMock.render(src);
    mermaidMock.cache.set(src.trim(), svg);
    return svg;
  },
}));

const AGENT: AgentInfo = {
  id: "a1",
  name: "Alice",
  model: "claude-opus-5-5",
  avatar: "🤖",
  color: "#528bff",
  isDefault: true,
};

const AGENT_B: AgentInfo = {
  id: "a2",
  name: "Bob",
  model: "claude-opus-5-5",
  avatar: "🦊",
  color: "#98c379",
  isDefault: false,
};

function boot(
  messagesByWs: Record<string, Message[]>,
  agents: AgentInfo[] = [AGENT],
): { sock: FakeSocket; container: HTMLElement; utils: ReturnType<typeof render> } {
  const wsIds = Object.keys(messagesByWs);
  const utils = render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  sock.receive({
    type: "init",
    workspaces: wsIds.map((id, i) => ({
      id,
      name: `ws-${id}`,
      project: "proj",
      hostId: "local",
      cwd: "/tmp/proj",
      agents,
      messages: [],
      createdAt: 100 - i,
    })),
    config: { presets: [], models: [], commands: [], hosts: {}, voiceEnabled: true },
    hosts: [],
  });
  for (const id of wsIds) {
    sock.receive({
      type: "workspace_messages",
      workspaceId: id,
      messages: messagesByWs[id],
      hasMore: false,
    });
  }
  act(() => {
    vi.advanceTimersByTime(30);
  });
  return { sock, container: utils.container, utils };
}

function lastSentChat(sock: FakeSocket): Record<string, unknown> | undefined {
  return [...sock.frames()].reverse().find((f) => f.type === "send_message");
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

describe("highlighter pure helpers", () => {
  const mk = (
    i: number,
    md: string,
    intent: PickItem["intent"] = "ask",
    author = "Alice",
  ): PickItem => ({
    key: `k${i}`,
    messageId: `m${i}`,
    blockPath: `c:0.${i}`,
    kind: "text",
    intent,
    author,
    markdown: md,
    preview: md,
  });

  const mkAnchorPick = (
    start: number,
    end: number,
    full: string,
    intent: PickItem["intent"],
  ): PickItem => {
    const exact = full.slice(start, end);
    return {
      key: `text:m1:${start}:${end}`,
      messageId: "m1",
      blockPath: null,
      kind: "text",
      intent,
      author: "Alice",
      markdown: exact,
      preview: exact,
      anchor: {
        messageId: "m1",
        start,
        end,
        exact,
        prefix: full.slice(Math.max(0, start - 24), start),
        suffix: full.slice(end, end + 24),
      },
    };
  };

  it("formats single amber ask concisely and groups multi-intent annotations with stable numbering", () => {
    expect(formatPicksMessage([mk(1, "使用 Web Worker 处理", "ask")])).toBe(
      "请解释这段内容。\n\n> 使用 Web Worker 处理",
    );

    const picks = [
      mk(1, "使用 Web Worker 处理", "ask"),
      mk(2, "先实现同步压缩", "adopt"),
      mk(3, "引入一个新的依赖", "fix"),
    ];
    expect(formatPicksMessage(picks, "第二个先做，第三个我希望保持零依赖。")).toBe(
      [
        "请根据以下标注处理。引用内容是上下文，标注意图是我的要求。",
        "",
        "### 采纳",
        "- [2] 请采用这个方案。",
        "  > 先实现同步压缩",
        "",
        "### 修改",
        "- [3] 请重新考虑或修改这里。",
        "  > 引入一个新的依赖",
        "",
        "### 提问",
        "- [1] 请解释这一点。",
        "  > 使用 Web Worker 处理",
        "",
        "### 补充说明",
        "第二个先做，第三个我希望保持零依赖。",
      ].join("\n"),
    );
  });

  it("guards literal @tokens inside quoted selections by prepending the intended recipient", () => {
    const cssPick = mk(1, "```css\n@media (max-width: 768px) {}\n```", "ask");
    expect(formatPicksMessage([cssPick], "", "Alice")).toBe(
      "@Alice\n\n请解释这段内容。\n\n> ```css\n> @media (max-width: 768px) {}\n> ```",
    );

    const bobMentionPick = mk(1, "Ask @Bob about this", "fix");
    expect(formatPicksMessage([bobMentionPick], "", "Alice")).toBe(
      "@Alice\n\n请重新考虑或修改这段内容。\n\n> Ask @Bob about this",
    );

    // Explicit user leading @Bob mention is preserved instead of overwritten.
    expect(formatPicksMessage([cssPick], "@Bob 看看这个媒体查询", "Alice")).toMatch(/^@Bob\n\n/);
  });

  it("merges same-intent overlaps and splits/replaces different-intent over-paints cleanly", () => {
    const full = "alpha beta gamma delta";
    const first = mkAnchorPick(0, 10, full, "ask"); // "alpha beta"
    const second = mkAnchorPick(6, 16, full, "ask"); // "beta gamma"
    const merged = applyTextHighlight([first], second);
    expect(merged).toHaveLength(1);
    expect(merged[0].anchor?.exact).toBe("alpha beta gamma");

    // Painting middle with coral ("fix") splits the amber highlight into left + right without stacking!
    const middleFix = mkAnchorPick(6, 10, full, "fix"); // "beta"
    const split = applyTextHighlight(merged, middleFix);
    expect(split.map((p) => [p.intent, p.anchor?.exact.trim()])).toEqual([
      ["ask", "alpha"],
      ["ask", "gamma"],
      ["fix", "beta"],
    ]);

    // Recoloring middleFix back to ask merges all three back into one clean span!
    const rejoined = recolorPick(split, middleFix.key, "ask");
    expect(rejoined).toHaveLength(1);
    expect(rejoined[0].intent).toBe("ask");
  });

  it("reorders picks cleanly without mutating the source array", () => {
    const list = [mk(1, "a"), mk(2, "b"), mk(3, "c")];
    expect(movePick(list, 1, -1).map((p) => p.key)).toEqual(["k2", "k1", "k3"]);
    expect(movePick(list, 1, 1).map((p) => p.key)).toEqual(["k1", "k3", "k2"]);
    expect(movePick(list, 0, -1)).toBe(list);
    expect(movePick(list, 2, 1)).toBe(list);
  });
});

describe("Highlight & Ask (Highlighter Pen & 52px Floating Dock)", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    mermaidMock.cache.clear();
    mermaidMock.render.mockClear();
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("enters highlighter mode cleanly with isolated .ink-layer, zero message pills/badges, and exits via Escape without opening keyboard", () => {
    const { container, utils } = boot({
      w1: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "First paragraph\n\nSecond paragraph",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
    });
    const textarea = container.querySelector("textarea.chat-input") as HTMLTextAreaElement;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    fireEvent.click(utils.getByLabelText("选择模式"));
    expect(document.activeElement).not.toBe(textarea);
    expect(container.querySelector(".messages.is-pick-mode")).not.toBeNull();
    // Original composer stays completely visible and untouched; Dock floats independently!
    expect(container.querySelector(".input-row.input-row-hidden")).toBeNull();
    expect(document.querySelector(".pick-shell.is-floating")).not.toBeNull();
    expect(container.querySelector("#msg-m1 > .ink-layer")).not.toBeNull();
    // Old blue-outline / recurring whole-message pill is completely gone.
    expect(container.querySelector(".pick-msg-toggle")).toBeNull();
    expect(utils.getByRole("region", { name: "选择模式操作栏" })).not.toBeNull();

    // Keyboard shortcuts 1/2/3 switch pens.
    fireEvent.keyDown(window, { key: "2" });
    expect(utils.getByRole("button", { name: "采纳" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "3" });
    expect(utils.getByRole("button", { name: "修改" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "1" });
    expect(utils.getByRole("button", { name: "提问" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(container.querySelector(".ink-layer")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);
  });

  it("paints exact Chinese & English substrings via drag (including reverse drag), renders ink strips, supports inline edit & undo", async () => {
    const { sock, container, utils } = boot({
      w1: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "我建议将图片压缩移到客户端，使用 Web Worker 处理。",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
    });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const p = container.querySelector("#msg-m1 p")!;
    const textNode = p.firstChild as Text;
    const layer = container.querySelector("#msg-m1 .ink-layer")!;
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(rect(0, 0, 400, 80));

    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [
          rect(r.startOffset * 10, 20, Math.max(10, (r.endOffset - r.startOffset) * 10), 18),
        ] as unknown as DOMRectList;
      r.getBoundingClientRect = () =>
        rect(r.startOffset * 10, 20, Math.max(10, (r.endOffset - r.startOffset) * 10), 18);
      return r;
    });

    // Map x coordinate directly to character offset inside textNode.
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: (x: number) => {
        const r = origCreateRange();
        const off = Math.max(0, Math.min(textNode.length, Math.floor(x / 10)));
        r.setStart(textNode, off);
        r.setEnd(textNode, off);
        return r;
      },
      configurable: true,
    });

    const startChar = textNode.data.indexOf("使用");
    const endChar = textNode.data.indexOf("处理") + 1;

    // Reverse drag: start at "处理" and drag left to "使用"!
    fireEvent.pointerDown(p, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: endChar * 10,
      clientY: 28,
    });
    fireEvent.pointerMove(p, {
      pointerId: 1,
      pointerType: "mouse",
      clientX: startChar * 10,
      clientY: 28,
    });
    expect(document.querySelector(".pick-live-preview")).not.toBeNull();
    fireEvent.pointerUp(p, {
      pointerId: 1,
      pointerType: "mouse",
      clientX: startChar * 10,
      clientY: 28,
    });

    // Rendered as an amber .ink-strip inside .ink-layer with zero DOM mutations inside <p>.
    expect(layer.querySelectorAll('.ink-strip[data-intent="ask"]')).toHaveLength(1);
    expect(p.childNodes).toHaveLength(1);
    expect(utils.getByLabelText("已选 1 处")).not.toBeNull();

    // Tapping existing ink enters inline edit mode in the Dock -> recolor to sage ("采纳")!
    fireEvent.pointerDown(p, {
      pointerId: 2,
      pointerType: "mouse",
      button: 0,
      clientX: (startChar + 2) * 10,
      clientY: 28,
    });
    fireEvent.pointerUp(p, {
      pointerId: 2,
      pointerType: "mouse",
      clientX: (startChar + 2) * 10,
      clientY: 28,
    });
    expect(document.querySelector(".pick-bar.is-editing")).not.toBeNull();
    fireEvent.click(utils.getByRole("button", { name: "采纳" }));
    expect(layer.querySelectorAll('.ink-strip[data-intent="adopt"]')).toHaveLength(1);
    fireEvent.click(utils.getByLabelText("完成编辑"));
    expect(document.querySelector(".pick-bar.is-editing")).toBeNull();

    // Ctrl+Z undoes the recolor back to amber!
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(layer.querySelectorAll('.ink-strip[data-intent="ask"]')).toHaveLength(1);

    // Direct send dispatches concise prompt for the painted substring.
    fireEvent.click(utils.getByLabelText("直接发送"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(String(lastSentChat(sock)!.content)).toBe("请解释这段内容。\n\n> 使用 Web Worker 处理");
  });

  it("supports immediate 0ms horizontal/diagonal touch drag-to-paint (including from message padding) while preserving vertical touch scroll", async () => {
    const { sock, container, utils } = boot({
      w1: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "我建议将图片压缩移到客户端，使用 Web Worker 处理。",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
    });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const msgEl = container.querySelector("#msg-m1")!;
    const p = container.querySelector("#msg-m1 p")!;
    const textNode = p.firstChild as Text;
    const layer = container.querySelector("#msg-m1 .ink-layer")!;
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(rect(0, 0, 400, 80));

    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [
          rect(r.startOffset * 10, 20, Math.max(10, (r.endOffset - r.startOffset) * 10), 18),
        ] as unknown as DOMRectList;
      r.getBoundingClientRect = () =>
        rect(r.startOffset * 10, 20, Math.max(10, (r.endOffset - r.startOffset) * 10), 18);
      return r;
    });
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: (x: number) => {
        const r = origCreateRange();
        const off = Math.max(0, Math.min(textNode.length, Math.floor(x / 10)));
        r.setStart(textNode, off);
        r.setEnd(textNode, off);
        return r;
      },
      configurable: true,
    });

    const mkTouch = (target: EventTarget, x: number, y: number, id = 1) => ({
      identifier: id,
      target,
      clientX: x,
      clientY: y,
    });

    // 1. Straight vertical swipe must hand off to native scroll (NOT preventDefault, NOT paint).
    fireEvent.touchStart(p, {
      touches: [mkTouch(p, 50, 28, 1)],
      changedTouches: [mkTouch(p, 50, 28, 1)],
    });
    const vertMove = new Event("touchmove", { bubbles: true, cancelable: true });
    Object.defineProperty(vertMove, "touches", { value: [mkTouch(p, 51, 68, 1)] });
    Object.defineProperty(vertMove, "changedTouches", { value: [mkTouch(p, 51, 68, 1)] });
    act(() => {
      p.dispatchEvent(vertMove);
    });
    expect(vertMove.defaultPrevented).toBe(false);
    fireEvent.touchEnd(p, {
      touches: [],
      changedTouches: [mkTouch(p, 51, 68, 1)],
    });
    expect(layer.querySelectorAll(".ink-strip")).toHaveLength(0);

    // 2. Immediate 0ms horizontal/diagonal swipe starting from .message padding paints right away!
    const startChar = textNode.data.indexOf("使用");
    const endChar = textNode.data.indexOf("处理") + 1;
    fireEvent.touchStart(msgEl, {
      touches: [mkTouch(msgEl, startChar * 10, 28, 2)],
      changedTouches: [mkTouch(msgEl, startChar * 10, 28, 2)],
    });
    // Zero timer advancement: move diagonally right on the very first touchmove!
    const horizMove = new Event("touchmove", { bubbles: true, cancelable: true });
    Object.defineProperty(horizMove, "touches", {
      value: [mkTouch(msgEl, (startChar + 2) * 10, 32, 2)],
    });
    Object.defineProperty(horizMove, "changedTouches", {
      value: [mkTouch(msgEl, (startChar + 2) * 10, 32, 2)],
    });
    act(() => {
      msgEl.dispatchEvent(horizMove);
    });
    expect(horizMove.defaultPrevented).toBe(true);
    expect(document.querySelector(".pick-live-preview")).not.toBeNull();

    // Continue curving downward/rightward across text: stays locked in paint mode!
    const curveMove = new Event("touchmove", { bubbles: true, cancelable: true });
    Object.defineProperty(curveMove, "touches", {
      value: [mkTouch(msgEl, endChar * 10, 48, 2)],
    });
    Object.defineProperty(curveMove, "changedTouches", {
      value: [mkTouch(msgEl, endChar * 10, 48, 2)],
    });
    act(() => {
      msgEl.dispatchEvent(curveMove);
    });
    expect(curveMove.defaultPrevented).toBe(true);

    fireEvent.touchEnd(msgEl, {
      touches: [],
      changedTouches: [mkTouch(msgEl, endChar * 10, 48, 2)],
    });

    expect(layer.querySelectorAll('.ink-strip[data-intent="ask"]')).toHaveLength(1);
    fireEvent.click(utils.getByLabelText("直接发送"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(String(lastSentChat(sock)!.content)).toBe("请解释这段内容。\n\n> 使用 Web Worker 处理");
  });

  it("supports nested lists, code blocks, table cells, mermaid & images, review drawer expansion (整条), collapsed AttachedPicksBar, and draft preservation", async () => {
    const richMd = [
      "1. Category Alpha",
      "   - Sub A1",
      "   - Sub A2",
      "",
      "```css",
      "@media (max-width: 768px) { color: red; }",
      "```",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "![Poster](shots/poster.png)",
    ].join("\n");

    const { sock, container, utils } = boot(
      {
        w1: [
          {
            id: "a1m",
            kind: "agent",
            agentId: "a1",
            content: richMd,
            timestamp: 1000,
            status: "done",
            events: [
              { kind: "tool_use", content: "**Read** notes.md", toolUseId: "t1", contentOffset: 0 },
            ],
          },
        ],
      },
      [AGENT, AGENT_B],
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull();

    const textarea = container.querySelector("textarea.chat-input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Keep this WIP note" } });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const allLis = [...container.querySelectorAll("#msg-a1m li")];
    const subA1 = allLis.find((li) => li.textContent?.trim() === "Sub A1")!;
    fireEvent.click(subA1);

    // Switch to coral pen ("修改") and pick the CSS code block containing @media!
    fireEvent.click(utils.getByRole("button", { name: "修改" }));
    fireEvent.click(container.querySelector("#msg-a1m .code-block code")!);

    // Switch to sage pen ("采纳") and tap Mermaid + Image without opening lightbox.
    fireEvent.click(utils.getByRole("button", { name: "采纳" }));
    fireEvent.click(container.querySelector("#msg-a1m .mermaid-diagram")!);
    fireEvent.click(container.querySelector("#msg-a1m .media-image-trigger")!);
    expect(container.querySelector(".media-lightbox")).toBeNull();

    // Clicking step-group chrome does not add a highlight.
    fireEvent.click(container.querySelector("#msg-a1m .step-header")!);
    expect(utils.getByLabelText("已选 4 处")).not.toBeNull();

    // Open review drawer -> reorder #2 up -> attach to draft!
    fireEvent.click(utils.getByLabelText("已选 4 处"));
    expect(utils.getByRole("region", { name: "已选内容列表" })).not.toBeNull();
    fireEvent.click(utils.getByLabelText("上移第 2 项"));
    fireEvent.click(utils.getByRole("button", { name: "加到草稿" }));

    // Collapsed AttachedPicksBar shows "4 处标注" and expands on tap.
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(textarea.value).toBe("Keep this WIP note");
    expect(utils.getByText("4 处标注")).not.toBeNull();
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(0);
    fireEvent.click(utils.getByText("4 处标注"));
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(4);

    // Re-enter via "继续标注", expand #1 to whole message ("整条") via drawer, then direct send.
    fireEvent.click(utils.getByRole("button", { name: "继续标注" }));
    fireEvent.click(utils.getByLabelText("已选 4 处"));
    fireEvent.click(utils.getAllByRole("button", { name: "整条" })[0]);
    fireEvent.click(utils.getByLabelText("直接发送"));
    await act(async () => {
      await Promise.resolve();
    });

    const content = String(lastSentChat(sock)!.content);
    // Because quoted content contains @media, intended recipient @Alice is prepended safely!
    expect(content).toMatch(/^@Alice\n\n/);
    expect(content).toContain("### 采纳");
    expect(content).toContain("### 修改");
    expect(content).toContain("### 提问");
    expect(content).toContain("```mermaid");
    expect(content).toContain("![Poster](shots/poster.png)");
    // Direct send preserved unrelated draft text!
    expect(textarea.value).toBe("Keep this WIP note");
    expect(container.querySelector(".attached-picks-bar")).toBeNull();
  });

  it("isolates highlighter mode and attached picks across workspace switches", () => {
    const { container, utils } = boot({
      w1: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "- Option in workspace 1",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
      w2: [
        {
          id: "m2",
          kind: "agent",
          agentId: "a1",
          content: "- Option in workspace 2",
          timestamp: 2000,
          status: "done",
          events: [],
        },
      ],
    });

    const selectWorkspace = (name: string) =>
      fireEvent.click(
        [...container.querySelectorAll(".task-item")].find(
          (el) => el.querySelector(".task-name-text")?.firstChild?.textContent === name,
        )!,
      );

    fireEvent.click(utils.getByLabelText("选择模式"));
    fireEvent.click(container.querySelector("#msg-m1 li")!);
    fireEvent.click(utils.getByLabelText("已选 1 处"));
    fireEvent.click(utils.getByRole("button", { name: "加到草稿" }));
    expect(utils.getByText("1 处标注")).not.toBeNull();

    fireEvent.click(utils.getByLabelText("选择模式"));
    expect(container.querySelector(".messages.is-pick-mode")).not.toBeNull();

    selectWorkspace("ws-w2");
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(container.querySelector(".attached-picks-bar")).toBeNull();

    selectWorkspace("ws-w1");
    expect(utils.getByText("1 处标注")).not.toBeNull();
  });
});
