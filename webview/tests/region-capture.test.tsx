import { FakeSocket } from "./fakeSocket";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, fireEvent } from "@testing-library/react";
import { App } from "../src/App";
import {
  capturePageRegion,
  renderedMediaContentRect,
  uploadRegionSnapshot,
} from "../src/chat/regionCapture";
import type { AgentInfo, Message } from "../src/state/useServer";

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

const AGENT: AgentInfo = {
  id: "a1",
  name: "Alice",
  model: "claude-opus-5-5",
  avatar: "🤖",
  color: "#528bff",
  isDefault: true,
};

describe("regionCapture unit tests", () => {
  let blobSeq = 0;

  beforeEach(() => {
    blobSeq = 0;
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL() {
          return `blob:crop-${++blobSeq}`;
        }
        static revokeObjectURL = vi.fn();
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("computes actual image content rect accounting for object-fit: contain letterboxing", () => {
    const img = document.createElement("img");
    img.style.objectFit = "contain";
    document.body.appendChild(img);
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue(rect(100, 50, 200, 200));

    // 400x200 landscape image inside a 200x200 box -> drawn at 200x100 centered vertically (top = 100)
    const r = renderedMediaContentRect(img, 400, 200);
    expect(r).toEqual({ left: 100, top: 100, width: 200, height: 100 });
  });

  it("crops origin-clean images with canvas and falls back cleanly for cross-origin images", async () => {
    document.body.innerHTML = `
      <div class="app">
        <div id="msg-m1" class="message">
          <div class="ink-layer"></div>
          <span class="media-image-wrap" data-media-path="shots/ui.png">
            <img id="same" src="/uploads/ui.png" alt="UI screenshot" />
          </span>
          <span class="media-image-wrap" data-media-path="https://cdn.other.test/pic.png">
            <img id="xorigin" src="https://cdn.other.test/pic.png" alt="Remote pic" />
          </span>
        </div>
      </div>
    `;
    const app = document.querySelector(".app")!;
    const layer = document.querySelector(".ink-layer")!;
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(rect(0, 0, 400, 400));

    const sameImg = document.getElementById("same") as HTMLImageElement;
    Object.defineProperty(sameImg, "complete", { value: true });
    Object.defineProperty(sameImg, "naturalWidth", { value: 400 });
    Object.defineProperty(sameImg, "naturalHeight", { value: 200 });
    vi.spyOn(sameImg, "getBoundingClientRect").mockReturnValue(rect(0, 0, 200, 100));

    const xImg = document.getElementById("xorigin") as HTMLImageElement;
    Object.defineProperty(xImg, "complete", { value: true });
    Object.defineProperty(xImg, "naturalWidth", { value: 400 });
    Object.defineProperty(xImg, "naturalHeight", { value: 200 });
    vi.spyOn(xImg, "getBoundingClientRect").mockReturnValue(rect(0, 200, 200, 100));

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) =>
      cb(new Blob(["png-bytes"], { type: type ?? "image/png" })),
    );

    const msgs: Message[] = [
      { id: "m1", kind: "agent", agentId: "a1", content: "", timestamp: 1, status: "done" },
    ];

    // Origin-clean image -> produces File + previewUrl + hasVisual: true
    const sameRes = await capturePageRegion(
      { left: 50, top: 25, width: 100, height: 50 },
      app,
      "fix",
      [AGENT],
      msgs,
    );
    expect(sameRes).not.toBeNull();
    expect(sameRes!.intent).toBe("fix");
    expect(sameRes!.region?.hasVisual).toBe(true);
    expect(sameRes!.region?.file).toBeInstanceOf(File);
    expect(sameRes!.region?.previewUrl).toBe("blob:crop-1");
    expect(sameRes!.region?.crop).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
    expect(drawImage).toHaveBeenCalledWith(sameImg, 100, 50, 200, 100, 0, 0, 200, 100);

    // Cross-origin image -> no canvas draw, falls back cleanly to structured asset + normalized crop
    drawImage.mockClear();
    const xRes = await capturePageRegion(
      { left: 50, top: 225, width: 100, height: 50 },
      app,
      "ask",
      [AGENT],
      msgs,
    );
    expect(xRes).not.toBeNull();
    expect(xRes!.region?.hasVisual).toBe(false);
    expect(drawImage).not.toHaveBeenCalled();
    expect(xRes!.markdown).toContain("https://cdn.other.test/pic.png");
    expect(xRes!.markdown).toContain("x=25%, y=25%, w=50%, h=50%");
  });

  it("captures Mermaid diagrams with source, SVG inverse coordinates, and intersecting node labels", async () => {
    document.body.innerHTML = `
      <div class="app">
        <div id="msg-m1" class="message">
          <div class="ink-layer"></div>
          <div class="mermaid-block" data-mermaid-source="graph TD&#10;  A[Worker] --> B[Upload]">
            <div class="mermaid-diagram">
              <svg viewBox="0 0 200 100">
                <text id="t1">Worker</text>
                <text id="t2">Upload</text>
              </svg>
            </div>
          </div>
        </div>
      </div>
    `;
    const app = document.querySelector(".app")!;
    const mermaid = document.querySelector(".mermaid-block")!;
    const diagram = document.querySelector(".mermaid-diagram")!;
    const svg = document.querySelector("svg")!;
    const t1 = document.getElementById("t1")!;
    const t2 = document.getElementById("t2")!;

    vi.spyOn(mermaid, "getBoundingClientRect").mockReturnValue(rect(0, 0, 200, 100));
    vi.spyOn(diagram, "getBoundingClientRect").mockReturnValue(rect(0, 0, 200, 100));
    vi.spyOn(t1, "getBoundingClientRect").mockReturnValue(rect(20, 20, 50, 20));
    vi.spyOn(t2, "getBoundingClientRect").mockReturnValue(rect(130, 60, 50, 20));
    svg.getScreenCTM = () =>
      ({
        inverse: () => ({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }),
      }) as unknown as DOMMatrix;

    const res = await capturePageRegion(
      { left: 10, top: 10, width: 80, height: 40 },
      app,
      "adopt",
      [AGENT],
      [{ id: "m1", kind: "agent", agentId: "a1", content: "", timestamp: 1, status: "done" }],
    );
    expect(res).not.toBeNull();
    expect(res!.region?.surface).toBe("Mermaid 图表");
    expect(res!.markdown).toContain("框内节点：Worker");
    expect(res!.markdown).not.toContain("框内节点：Worker、Upload");
    expect(res!.markdown).toContain("SVG(20, 20, 160×80)");
    expect(res!.markdown).toContain("```mermaid");
  });

  it("captures header, sidebar, and Send composer regions together while excluding Dock and password fields", async () => {
    document.body.innerHTML = `
      <div class="app">
        <div class="sidebar">
          <div class="sidebar-header">Workspaces</div>
          <div class="task-item"><span class="task-name-text">ws-alpha</span></div>
          <div class="sidebar-footer">
            <button class="status-footer-trigger">Codex 7d 84% left</button>
          </div>
        </div>
        <div class="panel-header">
          <span class="panel-title">agent-team — main</span>
          <div class="preview-split"><button class="preview-split-main">Preview · demo</button></div>
          <button class="agents-chip">Alice · idle</button>
        </div>
        <div class="input-area">
          <div class="input-row">
            <textarea placeholder="Message, or / for commands"></textarea>
            <button class="btn-primary-slot" aria-label="Send">Send</button>
          </div>
          <div class="pick-shell"><button>提问</button></div>
        </div>
        <input type="password" value="s3cr3t" />
      </div>
    `;
    const app = document.querySelector(".app")!;
    const sidebar = document.querySelector(".sidebar")!;
    const wsItem = document.querySelector(".task-item")!;
    const footer = document.querySelector(".sidebar-footer")!;
    const footerBtn = document.querySelector(".status-footer-trigger")!;
    const header = document.querySelector(".panel-header")!;
    const title = document.querySelector(".panel-title")!;
    const previewSplit = document.querySelector(".preview-split")!;
    const previewBtn = document.querySelector(".preview-split-main")!;
    const chip = document.querySelector(".agents-chip")!;
    const inputRow = document.querySelector(".input-row")!;
    const draft = document.querySelector("textarea")!;
    const sendBtn = document.querySelector(".btn-primary-slot")!;
    const dockBtn = document.querySelector(".pick-shell button")!;
    const pw = document.querySelector('input[type="password"]')!;
    vi.spyOn(app, "getBoundingClientRect").mockReturnValue(rect(0, 0, 800, 800));
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(rect(0, 0, 200, 800));
    vi.spyOn(wsItem, "getBoundingClientRect").mockReturnValue(rect(10, 50, 160, 24));
    vi.spyOn(footer, "getBoundingClientRect").mockReturnValue(rect(0, 744, 200, 56));
    vi.spyOn(footerBtn, "getBoundingClientRect").mockReturnValue(rect(12, 750, 176, 40));
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rect(200, 0, 600, 50));
    vi.spyOn(title, "getBoundingClientRect").mockReturnValue(rect(210, 10, 150, 24));
    vi.spyOn(previewSplit, "getBoundingClientRect").mockReturnValue(rect(365, 10, 130, 30));
    vi.spyOn(previewBtn, "getBoundingClientRect").mockReturnValue(rect(365, 10, 90, 30));
    vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(rect(510, 10, 120, 24));
    vi.spyOn(inputRow, "getBoundingClientRect").mockReturnValue(rect(200, 740, 600, 52));
    vi.spyOn(draft, "getBoundingClientRect").mockReturnValue(rect(250, 748, 400, 36));
    vi.spyOn(sendBtn, "getBoundingClientRect").mockReturnValue(rect(700, 748, 78, 34));
    vi.spyOn(dockBtn, "getBoundingClientRect").mockReturnValue(rect(300, 680, 60, 44));
    vi.spyOn(pw, "getBoundingClientRect").mockReturnValue(rect(10, 10, 100, 20));

    // Box covering sidebar + header + bottom composer all at once!
    const res = await capturePageRegion(
      { left: 0, top: 0, width: 790, height: 795 },
      app,
      "ask",
      [AGENT],
      [],
    );
    expect(res).not.toBeNull();
    expect(res!.messageId).toBe("__page__");
    expect(res!.region?.surface).toContain("会话栏");
    expect(res!.region?.surface).toContain("工作区顶栏");
    expect(res!.region?.surface).toContain("输入栏");
    expect(res!.region?.viewportRect).toEqual({ left: 0, top: 0, width: 790, height: 795 });
    expect(res!.markdown).toContain("ws-alpha");
    expect(res!.markdown).toContain("Codex 7d 84% left");
    expect(res!.markdown).toContain("Preview · demo");
    expect(res!.markdown).toContain("agent-team — main");
    expect(res!.markdown).toContain("Alice · idle");
    expect(res!.markdown).toContain("Send");
    expect(res!.markdown).toContain("Message, or / for commands");
    expect(res!.markdown).not.toContain("提问");
    expect(res!.markdown).not.toContain("s3cr3t");

    // Captures live DOM/HTML/style dump for disk snapshot without Dock or password fields.
    expect(res!.region?.dump).toBeDefined();
    expect(res!.region?.dump?.elements.some((e) => e.classes.includes("btn-primary-slot"))).toBe(
      true,
    );
    expect(res!.region?.dump?.html.join("\n")).toContain("btn-primary-slot");
    expect(res!.region?.dump?.html.join("\n")).not.toContain("pick-shell");
    expect(res!.region?.dump?.html.join("\n")).not.toContain("s3cr3t");

    const fetchMock = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ path: ".agent-team/debug/snapshot-test.json" }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await uploadRegionSnapshot([res!])).toBe(".agent-team/debug/snapshot-test.json");
    expect(fetchMock).toHaveBeenCalledWith(
      "debug/snapshot",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("expands image box selections to keep surrounding text instead of shrinking to image-only", async () => {
    document.body.innerHTML = `
      <div class="app">
        <div id="msg-m1" class="message">
          <div class="ink-layer"></div>
          <div class="message-content">
            <p>Above caption text</p>
            <span class="media-image-wrap" data-media-path="shots/ui.png">
              <img id="pic" src="/uploads/ui.png" alt="UI shot" />
            </span>
          </div>
        </div>
      </div>
    `;
    const app = document.querySelector(".app")!;
    const layer = document.querySelector(".ink-layer")!;
    const p = document.querySelector("p")!;
    const img = document.getElementById("pic") as HTMLImageElement;
    Object.defineProperty(img, "complete", { value: true });
    Object.defineProperty(img, "naturalWidth", { value: 200 });
    Object.defineProperty(img, "naturalHeight", { value: 100 });
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(rect(0, 0, 400, 300));
    vi.spyOn(p, "getBoundingClientRect").mockReturnValue(rect(10, 10, 180, 20));
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue(rect(10, 40, 200, 100));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) =>
      cb(new Blob(["png"], { type: type ?? "image/png" })),
    );

    const res = await capturePageRegion(
      { left: 0, top: 0, width: 220, height: 150 },
      app,
      "ask",
      [AGENT],
      [{ id: "m1", kind: "agent", agentId: "a1", content: "", timestamp: 1, status: "done" }],
    );
    expect(res).not.toBeNull();
    expect(res!.region?.hasVisual).toBe(true);
    expect(res!.markdown).toContain("选定图片区域");
    expect(res!.markdown).toContain("Above caption text");
  });

  it("clips scrolled-off elements hidden behind an overflow scroller so they do not leak into composer box selections", async () => {
    document.body.innerHTML = `
      <div class="app">
        <div class="messages" style="overflow-y: auto;">
          <div id="msg-m1" class="message">
            <div class="message-content"><p id="clipped-p">Hidden below scroller</p></div>
          </div>
        </div>
        <div class="input-area">
          <div class="input-row">
            <textarea placeholder="Message, or / for commands"></textarea>
            <button class="btn-primary-slot" aria-label="Send">Send</button>
          </div>
        </div>
      </div>
    `;
    const app = document.querySelector(".app")!;
    const scroller = document.querySelector(".messages")!;
    const msg = document.getElementById("msg-m1")!;
    const clippedP = document.getElementById("clipped-p")!;
    const inputRow = document.querySelector(".input-row")!;
    const sendBtn = document.querySelector(".btn-primary-slot")!;

    vi.spyOn(app, "getBoundingClientRect").mockReturnValue(rect(0, 0, 402, 874));
    // Scroller visible viewport ends at y = 740, while clippedP sits below it at y = 780..820!
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(0, 100, 402, 640));
    vi.spyOn(msg, "getBoundingClientRect").mockReturnValue(rect(0, 600, 402, 240));
    vi.spyOn(clippedP, "getBoundingClientRect").mockReturnValue(rect(20, 780, 340, 40));
    vi.spyOn(inputRow, "getBoundingClientRect").mockReturnValue(rect(12, 746, 378, 88));
    vi.spyOn(sendBtn, "getBoundingClientRect").mockReturnValue(rect(340, 786, 44, 44));

    const res = await capturePageRegion(
      { left: 10, top: 750, width: 380, height: 80 },
      app,
      "ask",
      [AGENT],
      [{ id: "m1", kind: "agent", agentId: "a1", content: "", timestamp: 1, status: "done" }],
    );
    expect(res).not.toBeNull();
    expect(res!.region?.surface).toBe("输入栏");
    expect(res!.markdown).toContain("Send");
    expect(res!.markdown).not.toContain("Hidden below scroller");
    expect(res!.region?.dump?.html.join("\n")).not.toContain("Hidden below scroller");
  });
});

describe("one-shot Box tool integration in App", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    Element.prototype.scrollIntoView = vi.fn();
    let seq = 0;
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL() {
          return `blob:app-crop-${++seq}`;
        }
        static revokeObjectURL = vi.fn();
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("arms Box via Dock button or B key, draws 4-corner live box, auto-returns to pen, distinguishes 已附截图 vs 已附内容引用, and uploads crop on send", async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === "debug/snapshot"
              ? { path: ".agent-team/debug/snapshot-region.json" }
              : { name: "crop.png", url: "uploads/crop.png" },
          ),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) =>
      cb(new Blob(["png"], { type: type ?? "image/png" })),
    );

    const utils = render(<App />);
    const sock = FakeSocket.instances.at(-1)!;
    act(() => sock.open());
    sock.receive({
      type: "init",
      workspaces: [
        {
          id: "w1",
          name: "ws-box",
          project: "proj",
          hostId: "local",
          cwd: "/tmp/proj",
          agents: [AGENT],
          messages: [],
          createdAt: 1,
        },
      ],
      config: { presets: [], models: [], commands: [], hosts: {}, voiceEnabled: true },
      hosts: [],
    });
    sock.receive({
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [
        {
          id: "m1",
          kind: "agent",
          agentId: "a1",
          content: "Look at this shot:\n\n![Demo](shots/demo.png)",
          timestamp: 1000,
          status: "done",
          events: [],
        },
      ],
      hasMore: false,
    });
    act(() => {
      vi.advanceTimersByTime(30);
    });

    // Position the header title & the image in viewport space.
    const title = utils.container.querySelector(".panel-title")!;
    vi.spyOn(title, "getBoundingClientRect").mockReturnValue(rect(10, 10, 180, 24));
    const img = utils.container.querySelector<HTMLImageElement>("#msg-m1 img")!;
    Object.defineProperty(img, "complete", { value: true });
    Object.defineProperty(img, "naturalWidth", { value: 300 });
    Object.defineProperty(img, "naturalHeight", { value: 200 });
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue(rect(20, 100, 300, 200));

    // Enter highlighter mode, arm Box via 'B' shortcut, verify overlay + Escape cancel.
    fireEvent.click(utils.getByLabelText("选择模式"));
    fireEvent.keyDown(window, { key: "b" });
    expect(document.querySelector(".box-capture-overlay")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".box-capture-overlay")).toBeNull();
    expect(utils.container.querySelector(".messages.is-pick-mode")).not.toBeNull();

    // Arm Box via Dock button: Send composer stays VISIBLE for box-selecting!
    fireEvent.click(utils.getByLabelText("框选页面区域"));
    expect(utils.container.querySelector(".input-row.input-row-hidden")).toBeNull();
    fireEvent.click(utils.getByRole("button", { name: "修改" }));
    const overlay1 = document.querySelector(".box-capture-overlay")!;
    fireEvent.pointerDown(overlay1, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientX: 5,
      clientY: 5,
    });
    fireEvent.pointerMove(overlay1, {
      pointerId: 1,
      pointerType: "mouse",
      clientX: 200,
      clientY: 40,
    });
    expect(document.querySelectorAll(".box-tick")).toHaveLength(4);
    await act(async () => {
      fireEvent.pointerUp(overlay1, {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 200,
        clientY: 40,
      });
      await Promise.resolve();
    });
    // Continuous Box mode: overlay STAYS active for drawing multiple regions, composer stays visible,
    // and a visible .page-box-strip remains painted on the header!
    expect(document.querySelector(".box-capture-overlay")).not.toBeNull();
    expect(utils.container.querySelector(".input-row.input-row-hidden")).toBeNull();
    expect(document.querySelectorAll(".page-box-strip.intent-fix")).toHaveLength(1);
    expect(utils.getByLabelText("已选 1 处")).not.toBeNull();

    // Drag a 2nd box immediately over the image without re-tapping Box -> creates visual crop (not uploaded yet!).
    const overlay2 = document.querySelector(".box-capture-overlay")!;
    fireEvent.pointerDown(overlay2, {
      pointerId: 2,
      pointerType: "mouse",
      button: 0,
      clientX: 40,
      clientY: 120,
    });
    fireEvent.pointerMove(overlay2, {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 200,
      clientY: 240,
    });
    await act(async () => {
      fireEvent.pointerUp(overlay2, {
        pointerId: 2,
        pointerType: "mouse",
        clientX: 200,
        clientY: 240,
      });
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Tapping Box button again cleanly exits continuous Box mode back to highlighter pen.
    fireEvent.click(utils.getByLabelText("框选页面区域"));
    expect(document.querySelector(".box-capture-overlay")).toBeNull();

    // Open review drawer -> distinguishes DOM快照 vs 已附截图 · DOM快照 with thumbnail!
    fireEvent.click(utils.getByLabelText("已选 2 处"));
    expect(utils.getByText(/· 已附DOM快照/)).not.toBeNull();
    expect(utils.getByText(/已附截图 · DOM快照/)).not.toBeNull();
    expect(document.querySelector(".pick-tray-thumb")).not.toBeNull();

    // Direct send uploads both the cropped image AND the HTML/DOM snapshot to disk!
    await act(async () => {
      fireEvent.click(utils.getByLabelText("直接发送"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith("upload", expect.objectContaining({ method: "POST" }));
    expect(fetchMock).toHaveBeenCalledWith(
      "debug/snapshot",
      expect.objectContaining({ method: "POST" }),
    );
    const sent = [...sock.frames()].reverse().find((f) => f.type === "send_message");
    expect(sent).toMatchObject({
      type: "send_message",
      images: [{ url: "uploads/crop.png" }],
    });
    expect(String(sent?.content)).toContain("工作区顶栏");
    expect(String(sent?.content)).toContain("选定图片区域");
    expect(String(sent?.content)).toContain(
      "DOM/HTML 快照：`.agent-team/debug/snapshot-region.json`",
    );
  });
});
