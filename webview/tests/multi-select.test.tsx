import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import { formatPicksMessage, movePick, type PickItem } from "../src/chat/multiSelect";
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

class FakeSocket {
  static instances: FakeSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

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
    config: { presets: [], models: [], commands: [], hosts: {} },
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

describe("multiSelect pure helpers", () => {
  const mk = (i: number, md: string, author = "Alice"): PickItem => ({
    key: `k${i}`,
    messageId: `m${i}`,
    blockPath: `c:0.${i}`,
    kind: "list-item",
    author,
    markdown: md,
    preview: md,
  });

  it("formats picks with numbered author blockquotes and preserves leading @mention", () => {
    const picks = [mk(1, "**Rikka** — Chuunibyou"), mk(2, "```ts\nconst x = 1;\n```", "You")];
    expect(formatPicksMessage(picks)).toBe(
      [
        "> **[1] Alice**",
        "> **Rikka** — Chuunibyou",
        "",
        "> **[2] You**",
        "> ```ts",
        "> const x = 1;",
        "> ```",
      ].join("\n"),
    );
    expect(formatPicksMessage(picks, "帮我展开说说")).toContain("\n\n帮我展开说说");
    expect(formatPicksMessage(picks, "@Bob 看看这两个")).toBe(
      [
        "@Bob",
        "",
        "> **[1] Alice**",
        "> **Rikka** — Chuunibyou",
        "",
        "> **[2] You**",
        "> ```ts",
        "> const x = 1;",
        "> ```",
        "",
        "看看这两个",
      ].join("\n"),
    );
  });

  it("reorders picks cleanly without mutating the source array", () => {
    const list = [mk(1, "a"), mk(2, "b"), mk(3, "c")];
    expect(movePick(list, 1, -1).map((p) => p.key)).toEqual(["k2", "k1", "k3"]);
    expect(movePick(list, 1, 1).map((p) => p.key)).toEqual(["k1", "k3", "k2"]);
    expect(movePick(list, 0, -1)).toBe(list);
    expect(movePick(list, 2, 1)).toBe(list);
  });
});

describe("chat Multi-Select (Pick Mode)", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    mermaidMock.cache.clear();
    mermaidMock.render.mockClear();
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("enters Pick Mode by blurring active textarea and never focuses textarea on exit or Escape", () => {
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
    expect(container.querySelector(".input-row.input-row-hidden")).not.toBeNull();
    expect(utils.getByRole("region", { name: "选择模式操作栏" })).not.toBeNull();

    // Exit via Escape without focusing textarea.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);

    // Enter again and exit via button without focusing textarea.
    fireEvent.click(utils.getByLabelText("选择模式"));
    fireEvent.click(utils.getByRole("button", { name: "退出" }));
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);
  });

  it("picks nested list items without double-toggling parent, plus loose list items, deselecting & renumbering", () => {
    const md = [
      "1. Category Alpha",
      "   - Sub A1",
      "   - Sub A2",
      "2. Category Beta",
      "",
      "   Beta detail paragraph",
    ].join("\n");
    const { container, utils } = boot({
      w1: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: md,
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
    });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const allLis = [...container.querySelectorAll("#msg-m1 li")];
    const outerAlpha = allLis.find((li) => li.textContent?.includes("Category Alpha"))!;
    const subA1 = allLis.find((li) => li.textContent?.trim() === "Sub A1")!;
    const subA2 = allLis.find((li) => li.textContent?.trim() === "Sub A2")!;
    const betaLi = allLis.find((li) => li.textContent?.includes("Category Beta"))!;
    const betaDetailP = betaLi.querySelector("p:last-of-type")!;

    // Tapping inner Sub A1 selects ONLY Sub A1, never outerAlpha.
    fireEvent.click(subA1);
    expect(subA1.getAttribute("data-pick-selected")).toBe("true");
    expect(subA1.getAttribute("data-pick-order")).toBe("1");
    expect(outerAlpha.getAttribute("data-pick-selected")).toBeNull();

    // Tapping Sub A2 gets order 2.
    fireEvent.click(subA2);
    expect(subA2.getAttribute("data-pick-order")).toBe("2");

    // Tapping a <p> inside loose list item betaLi resolves to betaLi (not <p>).
    fireEvent.click(betaDetailP);
    expect(betaDetailP.getAttribute("data-pick-selected")).toBeNull();
    expect(betaLi.getAttribute("data-pick-selected")).toBe("true");
    expect(betaLi.getAttribute("data-pick-order")).toBe("3");
    expect(utils.getByText("已选 3 项")).not.toBeNull();

    // Deselecting #1 (subA1) cleanly renumbers subA2 -> 1 and betaLi -> 2.
    fireEvent.click(subA1);
    expect(subA1.getAttribute("data-pick-selected")).toBeNull();
    expect(subA2.getAttribute("data-pick-order")).toBe("1");
    expect(betaLi.getAttribute("data-pick-order")).toBe("2");
    expect(utils.getByText("已选 2 项")).not.toBeNull();
  });

  it("picks paragraphs, headings, code blocks, blockquotes, table rows, mermaid diagrams, media, and whole messages across multiple messages", async () => {
    const richMd = [
      "## Candidate Comparison",
      "",
      "Intro paragraph with a [web link](https://example.com).",
      "",
      "> A memorable quote",
      "",
      "```ts",
      "const pick = true;",
      "```",
      "",
      "| Name | Show |",
      "| --- | --- |",
      "| Rikka | Chuunibyou |",
      "| Mikoto | Railgun |",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "![Poster](shots/poster.png)",
    ].join("\n");

    const { sock, container, utils } = boot({
      w1: [
        {
          id: "u1",
          kind: "user",
          agentId: null,
          content: "Please list some options.",
          timestamp: 900,
          status: "done",
        },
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
    });

    // Let Mermaid render its SVG before entering pick mode.
    act(() => {
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull();

    fireEvent.click(utils.getByLabelText("选择模式"));

    // 1. Whole user message toggle
    const userToggle = container.querySelector("#msg-u1 .pick-msg-toggle")!;
    fireEvent.click(userToggle);
    expect(container.querySelector("#msg-u1")?.getAttribute("data-pick-whole-order")).toBe("1");

    // 2. Heading
    const heading = container.querySelector("#msg-a1m h2")!;
    fireEvent.click(heading);
    expect(heading.getAttribute("data-pick-order")).toBe("2");

    // 3. Paragraph (click directly on <a> link to verify link navigation is suppressed!)
    const link = container.querySelector("#msg-a1m p a")!;
    const linkEv = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, linkEv);
    expect(linkEv.defaultPrevented).toBe(true);
    const introP = link.closest("p")!;
    expect(introP.getAttribute("data-pick-order")).toBe("3");

    // 4. Blockquote (clicking inner <p> resolves to <blockquote>)
    const bqP = container.querySelector("#msg-a1m blockquote p")!;
    fireEvent.click(bqP);
    expect(container.querySelector("#msg-a1m blockquote")?.getAttribute("data-pick-order")).toBe(
      "4",
    );

    // 5. Code block (clicking inside <code> resolves to .code-block)
    const codeEl = container.querySelector("#msg-a1m .code-block code")!;
    fireEvent.click(codeEl);
    expect(container.querySelector("#msg-a1m .code-block")?.getAttribute("data-pick-order")).toBe(
      "5",
    );

    // 6. Table row (clicking <td> picks tbody tr and sets row badge on first cell)
    const secondRow = container.querySelectorAll("#msg-a1m tbody tr")[1];
    fireEvent.click(secondRow.querySelector("td")!);
    expect(secondRow.getAttribute("data-pick-order")).toBe("6");
    expect(secondRow.firstElementChild?.getAttribute("data-pick-row-order")).toBe("6");

    // 7. Mermaid diagram (clicking SVG does NOT open lightbox, picks .mermaid-block!)
    const mermaidDiagram = container.querySelector("#msg-a1m .mermaid-diagram")!;
    fireEvent.click(mermaidDiagram);
    expect(container.querySelector(".media-lightbox")).toBeNull();
    expect(
      container.querySelector("#msg-a1m .mermaid-block")?.getAttribute("data-pick-order"),
    ).toBe("7");

    // 8. Image media preview (clicking image button does NOT open lightbox, picks .media-image-wrap!)
    const imgBtn = container.querySelector("#msg-a1m .media-image-trigger")!;
    fireEvent.click(imgBtn);
    expect(container.querySelector(".media-lightbox")).toBeNull();
    expect(
      container.querySelector("#msg-a1m .media-image-wrap")?.getAttribute("data-pick-order"),
    ).toBe("8");

    // Clicking inside .step-group is ignored (does not pick).
    const stepHeader = container.querySelector("#msg-a1m .step-header")!;
    fireEvent.click(stepHeader);
    expect(utils.getByText("已选 8 项")).not.toBeNull();

    // Direct send sends all 8 items formatted cleanly without focusing textarea.
    const textarea = container.querySelector("textarea.chat-input") as HTMLTextAreaElement;
    fireEvent.click(utils.getByRole("button", { name: "直接发送" }));
    await act(async () => {
      await Promise.resolve();
    });

    const sent = lastSentChat(sock);
    expect(sent).toBeDefined();
    const content = String(sent!.content);
    expect(content).toContain("> **[1] You**\n> Please list some options.");
    expect(content).toContain("> **[2] Alice**\n> ## Candidate Comparison");
    expect(content).toContain(
      "> **[3] Alice**\n> Intro paragraph with a [web link](https://example.com).",
    );
    expect(content).toContain("> **[4] Alice**\n> > A memorable quote");
    expect(content).toContain("> **[5] Alice**\n> ```ts\n> const pick = true;\n> ```");
    expect(content).toContain(
      "> **[6] Alice**\n> | Name | Show |\n> | --- | --- |\n> | Mikoto | Railgun |",
    );
    expect(content).toContain("> **[7] Alice**\n> ```mermaid\n> graph TD\n>   A --> B\n> ```");
    expect(content).toContain("> **[8] Alice**\n> ![Poster](shots/poster.png)");
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);
  });

  it("supports tray inspection, reordering, removal, attaching as chips without focusing textarea, and sending with empty text or custom note", async () => {
    const { sock, container, utils } = boot(
      {
        w1: [
          {
            id: "m1",
            kind: "agent",
            agentId: "a1",
            content: "- First choice\n- Second choice\n- Third choice",
            timestamp: 1000,
            status: "done",
            events: [],
          },
        ],
      },
      [AGENT, AGENT_B],
    );

    const textarea = container.querySelector("textarea.chat-input") as HTMLTextAreaElement;
    // User already typed a note before entering pick mode.
    fireEvent.change(textarea, { target: { value: "@Bob 选这两个" } });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const lis = [...container.querySelectorAll("#msg-m1 li")];
    fireEvent.click(lis[0]);
    fireEvent.click(lis[1]);
    fireEvent.click(lis[2]);

    // Open tray, move #2 up to #1, remove #3.
    fireEvent.click(utils.getByRole("button", { name: /已选 3 项/ }));
    expect(utils.getByRole("region", { name: "已选内容列表" })).not.toBeNull();
    fireEvent.click(utils.getByLabelText("上移第 2 项"));
    expect(lis[1].getAttribute("data-pick-order")).toBe("1");
    expect(lis[0].getAttribute("data-pick-order")).toBe("2");
    fireEvent.click(utils.getByLabelText("移除第 3 项"));
    expect(lis[2].getAttribute("data-pick-selected")).toBeNull();

    // Attach to draft: exits pick mode, keeps textarea value intact, NEVER focuses textarea!
    fireEvent.click(utils.getByRole("button", { name: "挂到草稿" }));
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);
    expect(textarea.value).toBe("@Bob 选这两个");
    expect(utils.getByRole("region", { name: "已挂到草稿的选择项" })).not.toBeNull();
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(2);

    // Send combines attached chips + draft note with leading @Bob lifted to top!
    fireEvent.click(container.querySelector(".btn-primary-slot")!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(String(lastSentChat(sock)!.content)).toBe(
      [
        "@Bob",
        "",
        "> **[1] Alice**",
        "> Second choice",
        "",
        "> **[2] Alice**",
        "> First choice",
        "",
        "选这两个",
      ].join("\n"),
    );
    expect(textarea.value).toBe("");
    expect(container.querySelector(".attached-picks-bar")).toBeNull();

    // Also verify sending with EMPTY textarea works when picks are attached!
    fireEvent.click(utils.getByLabelText("选择模式"));
    fireEvent.click(container.querySelectorAll("#msg-m1 li")[2]);
    fireEvent.click(utils.getByRole("button", { name: "挂到草稿" }));
    const sendBtn = container.querySelector(".btn-primary-slot") as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    expect(document.activeElement).not.toBe(textarea);
    fireEvent.click(sendBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(String(lastSentChat(sock)!.content)).toBe("> **[1] Alice**\n> Third choice");
    expect(container.querySelector(".attached-picks-bar")).toBeNull();
  });

  it("isolates pick mode and attached draft picks per workspace on workspace switch", () => {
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

    // Attach a pick in w1, then re-enter pick mode.
    fireEvent.click(utils.getByLabelText("选择模式"));
    fireEvent.click(container.querySelector("#msg-m1 li")!);
    fireEvent.click(utils.getByRole("button", { name: "挂到草稿" }));
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(1);

    fireEvent.click(utils.getByLabelText("选择模式"));
    expect(container.querySelector(".messages.is-pick-mode")).not.toBeNull();

    // Switch to w2: pick mode exits and w1's attached chips do NOT leak into w2.
    selectWorkspace("ws-w2");
    expect(container.querySelector("#msg-m2")).not.toBeNull();
    expect(container.querySelector(".messages.is-pick-mode")).toBeNull();
    expect(container.querySelector(".attached-picks-bar")).toBeNull();

    // Switch back to w1: w1's own attached chip is still intact.
    selectWorkspace("ws-w1");
    expect(container.querySelector("#msg-m1")).not.toBeNull();
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(1);
  });

  it("picks video and uploaded user images, supports clear/+继续选择, and preserves unrelated draft on direct send", async () => {
    const { sock, container, utils } = boot({
      w1: [
        {
          id: "u1",
          kind: "user",
          agentId: null,
          content: "Check these screenshots",
          images: [{ name: "shot.png", url: "uploads/shot.png" }],
          timestamp: 900,
          status: "done",
        },
        {
          id: "a1m",
          kind: "agent",
          agentId: "a1",
          content: "Here is a clip:\n\n![Demo](clips/demo.mp4)",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
    });

    const textarea = container.querySelector("textarea.chat-input") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Keep this WIP note" } });

    fireEvent.click(utils.getByLabelText("选择模式"));
    const uploadedImg = container.querySelector("#msg-u1 .msg-images .media-image-trigger")!;
    const videoEl = container.querySelector("#msg-a1m .file-video video")!;
    fireEvent.click(uploadedImg);
    fireEvent.click(videoEl);
    expect(container.querySelector(".media-lightbox")).toBeNull();
    expect(utils.getByText("已选 2 项")).not.toBeNull();

    // Clear resets selection to 0.
    fireEvent.click(utils.getByRole("button", { name: "清空" }));
    expect(container.querySelectorAll("[data-pick-selected]")).toHaveLength(0);

    // Pick uploaded image, attach to draft, then re-enter via "+ 继续选择" and add video.
    fireEvent.click(uploadedImg);
    fireEvent.click(utils.getByRole("button", { name: "挂到草稿" }));
    expect(container.querySelectorAll(".attached-pick-chip")).toHaveLength(1);

    fireEvent.click(utils.getByRole("button", { name: "+ 继续选择" }));
    expect(
      container
        .querySelector("#msg-u1 .msg-images .media-image-wrap")
        ?.getAttribute("data-pick-order"),
    ).toBe("1");
    fireEvent.click(videoEl);
    expect(container.querySelector("#msg-a1m .file-video")?.getAttribute("data-pick-order")).toBe(
      "2",
    );

    // Direct send sends both media picks, clears attached chips that were sent, and preserves WIP textarea draft!
    fireEvent.click(utils.getByRole("button", { name: "直接发送" }));
    await act(async () => {
      await Promise.resolve();
    });
    const content = String(lastSentChat(sock)!.content);
    expect(content).toContain("![shot.png](shot.png)");
    expect(content).toContain("[Video: Demo](api/file/raw?ws=w1&path=clips%2Fdemo.mp4)");
    expect(textarea.value).toBe("Keep this WIP note");
    expect(container.querySelector(".attached-picks-bar")).toBeNull();
    expect(document.activeElement).not.toBe(textarea);
  });
});
