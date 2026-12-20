import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, fireEvent, waitFor } from "@testing-library/react";
import { FilesPanel, type FileView } from "../src/panels/FilesPanel";
import { SidePanel } from "../src/panels/SidePanel";
import { FilePreview } from "../src/project/NotesView";
import { MdBlock, StreamingMdBlock, hasUnclosedFence } from "../src/chat/markdown";
import { MessageItem } from "../src/chat/messages";
import {
  MediaUrlContext,
  PREVIEW_IMAGE_MIN_BYTES,
  isAudioPath,
  isResizableImagePath,
  isVideoPath,
  previewImageUrl,
  videoPosterUrl,
  workspaceMediaUrl,
} from "../src/media/mediaUrl";
import { parseFileRef } from "../src/chat/fileRef";
import { prepareLightboxSvg } from "../src/media/MediaLightbox";
import type { AgentInfo, Message } from "../src/state/useServer";

const mermaidMock = vi.hoisted(() => ({
  render: vi.fn((src: string) => {
    if (src.includes("INVALID")) return Promise.reject(new Error("Parse error on line 1"));
    return Promise.resolve(
      `<svg id="mmd-1" width="100%" style="max-width: 800px;" viewBox="0 0 800 500" data-mermaid="ok"><style>#mmd-1 text{fill:#fff}</style><text>${src}</text></svg>`,
    );
  }),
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

const agents: AgentInfo[] = [
  { id: "a1", name: "Alice", model: "m", avatar: "🤖", color: "#888", isDefault: true },
];

describe("mediaUrl helpers & media file refs", () => {
  it("classifies media extensions and builds preview/poster URLs", () => {
    expect(isVideoPath("demo.mp4")).toBe(true);
    expect(isVideoPath("dir/clip.WEBM?x=1")).toBe(true);
    expect(isVideoPath("pic.png")).toBe(false);
    expect(isAudioPath("voice.mp3")).toBe(true);
    expect(isAudioPath("note.m4a")).toBe(true);
    expect(isResizableImagePath("photo.png")).toBe(true);
    expect(isResizableImagePath("logo.svg")).toBe(false);
    expect(isResizableImagePath("anim.gif")).toBe(false);

    expect(
      previewImageUrl("api/file/raw?ws=w1&path=a.png", 1200, "a.png", PREVIEW_IMAGE_MIN_BYTES + 1),
    ).toBe("api/file/raw?ws=w1&path=a.png&w=1200");
    // Small files and SVGs skip transcoding
    expect(previewImageUrl("api/file/raw?ws=w1&path=a.png", 1200, "a.png", 1024)).toBe(
      "api/file/raw?ws=w1&path=a.png",
    );
    expect(previewImageUrl("api/file/raw?ws=w1&path=a.svg", 1200, "a.svg", 500_000)).toBe(
      "api/file/raw?ws=w1&path=a.svg",
    );
    expect(previewImageUrl("https://cdn.example.com/a.png", 1200, "a.png")).toBe(
      "https://cdn.example.com/a.png",
    );
    expect(videoPosterUrl("api/file/raw?ws=w1&path=a.mp4")).toBe(
      "api/file/raw?ws=w1&path=a.mp4&poster=1",
    );
    expect(videoPosterUrl("https://cdn.example.com/a.mp4")).toBeUndefined();
    expect(workspaceMediaUrl("w1", "uploads/123.png")).toBe("uploads/123.png");
    expect(workspaceMediaUrl("w1", "shots/ui.png")).toBe("api/file/raw?ws=w1&path=shots%2Fui.png");
  });

  it("recognizes video and audio filenames in parseFileRef", () => {
    expect(parseFileRef("demo.mp4")).toEqual({ path: "demo.mp4" });
    expect(parseFileRef("recordings/run.webm")).toEqual({ path: "recordings/run.webm" });
    expect(parseFileRef("audio.m4a")).toEqual({ path: "audio.m4a" });
  });
});

describe("FilesPanel video, audio, image preview & lightbox", () => {
  let views: Record<string, FileView>;

  beforeEach(() => {
    views = {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const p = new URLSearchParams(url.split("?")[1]).get("path")!;
        const v = views[p];
        return Promise.resolve({
          ok: !!v,
          status: v ? 200 : 404,
          json: () => Promise.resolve(v ?? { error: "Not found" }),
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders an inline mobile-friendly video player with poster and error fallback", async () => {
    views["demo.mp4"] = { kind: "video", path: "/w/demo.mp4", size: 2_500_000 };
    const { container, getByText } = render(
      <FilesPanel wsId="w1" target={{ path: "demo.mp4" }} roots={[]} />,
    );
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fdemo.mp4");
    expect(video.getAttribute("poster")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fdemo.mp4&poster=1");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");

    fireEvent.error(video);
    expect(getByText(/cannot be played in this browser/i)).toBeTruthy();
  });

  it("renders an inline audio player", async () => {
    views["clip.mp3"] = { kind: "audio", path: "/w/clip.mp3", size: 420_000 };
    const { container } = render(<FilesPanel wsId="w1" target={{ path: "clip.mp3" }} roots={[]} />);
    await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
    const audio = container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fclip.mp3");
    expect(audio.getAttribute("preload")).toBe("metadata");
  });

  it("loads a WebP preview for large images, toggles original, and opens the zoom lightbox", async () => {
    views["big.png"] = { kind: "image", path: "/w/big.png", size: 4 * 1024 * 1024 };
    const { container, getByText } = render(
      <FilesPanel wsId="w1" target={{ path: "big.png" }} roots={[]} />,
    );
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fbig.png&w=1200");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");

    // Open lightbox on click
    fireEvent.click(container.querySelector(".media-image-trigger")!);
    const dialog = document.body.querySelector(".media-lightbox")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fbig.png&w=1600",
    );

    // Zoom controls & original switch inside lightbox
    fireEvent.click(dialog.querySelector('[aria-label="Zoom in"]')!);
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("125%");
    fireEvent.click(dialog.querySelector(".media-lb-pct")!);
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("100%");

    const origBtn = [...dialog.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Original"),
    )!;
    fireEvent.click(origBtn);
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fbig.png",
    );

    // Escape closes lightbox
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector(".media-lightbox")).toBeNull();

    // Load original inline
    fireEvent.click(getByText("Load original"));
    expect(container.querySelector("img")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fbig.png",
    );
  });

  it("falls back automatically to original image when a ?w= preview request errors in inline or lightbox view", async () => {
    views["big.png"] = { kind: "image", path: "/w/big.png", size: 4 * 1024 * 1024 };
    const { container } = render(<FilesPanel wsId="w1" target={{ path: "big.png" }} roots={[]} />);
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fbig.png&w=1200");

    // Open lightbox first while preview is active, then simulate lightbox ?w=1600 failure
    fireEvent.click(container.querySelector(".media-image-trigger")!);
    const dialog = document.body.querySelector(".media-lightbox")!;
    const lbImg = dialog.querySelector("img")!;
    expect(lbImg.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fbig.png&w=1600");
    fireEvent.error(lbImg);
    expect(lbImg.getAttribute("src")).toBe("api/file/raw?ws=w1&path=%2Fw%2Fbig.png");
    fireEvent.keyDown(window, { key: "Escape" });

    // Simulate inline ?w=1200 thumbnail failure -> falls back to original URL immediately
    fireEvent.error(img);
    expect(container.querySelector("img")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fbig.png",
    );
  });

  it("supports non-passive touch panning, 2->1 finger pinch-to-pan handoff, and rapid consecutive drags without misfiring double-tap reset", async () => {
    views["big.png"] = { kind: "image", path: "/w/big.png", size: 4 * 1024 * 1024 };
    const { container } = render(<FilesPanel wsId="w1" target={{ path: "big.png" }} roots={[]} />);
    await waitFor(() => expect(container.querySelector(".media-image-trigger")).not.toBeNull());
    fireEvent.click(container.querySelector(".media-image-trigger")!);

    const dialog = document.body.querySelector<HTMLElement>(".media-lightbox")!;
    const stage = dialog.querySelector<HTMLElement>(".media-lightbox-stage")!;
    const content = dialog.querySelector<HTMLElement>(".media-lightbox-content")!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 400,
      right: 300,
      bottom: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const mkTouch = (id: number, x: number, y: number) => ({
      identifier: id,
      target: stage,
      clientX: x,
      clientY: y,
    });
    const dispatchTouch = (
      type: string,
      touches: Array<{ identifier: number; target: EventTarget; clientX: number; clientY: number }>,
      changed = touches,
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "touches", { value: touches });
      Object.defineProperty(ev, "changedTouches", { value: changed });
      act(() => {
        stage.dispatchEvent(ev);
      });
      return ev;
    };

    // 1. Pinch zoom from distance 100 -> 200 (200%)
    dispatchTouch("touchstart", [mkTouch(1, 100, 200), mkTouch(2, 200, 200)]);
    const pinchMove = dispatchTouch("touchmove", [mkTouch(1, 50, 200), mkTouch(2, 250, 200)]);
    expect(pinchMove.defaultPrevented).toBe(true);
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("200%");

    // 2. Lift finger 2 only -> seamless 1-finger pan handoff with finger 1!
    dispatchTouch("touchend", [mkTouch(1, 50, 200)], [mkTouch(2, 250, 200)]);
    const panMove1 = dispatchTouch("touchmove", [mkTouch(1, 90, 230)]);
    expect(panMove1.defaultPrevented).toBe(true);
    expect(content.style.transform).toContain("translate3d(40px, 30px, 0) scale(2)");
    dispatchTouch("touchend", [], [mkTouch(1, 90, 230)]);

    // 3. Immediately start a second pan drag (< 280ms later): must NOT trigger double-tap reset!
    dispatchTouch("touchstart", [mkTouch(3, 120, 200)]);
    dispatchTouch("touchmove", [mkTouch(3, 150, 220)]);
    dispatchTouch("touchend", [], [mkTouch(3, 150, 220)]);
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("200%");
    expect(content.style.transform).toContain("translate3d(70px, 50px, 0) scale(2)");
  });

  it("closes only the lightbox on Escape when open over a SidePanel and restores focus", async () => {
    views["big.png"] = { kind: "image", path: "/w/big.png", size: 4 * 1024 * 1024 };
    const closePanel = vi.fn();
    const { container } = render(
      <SidePanel
        title="Files"
        pinned={false}
        maximized={false}
        inset={0}
        width={500}
        onPin={() => {}}
        onMaximize={() => {}}
        onClose={closePanel}
        onWidth={() => {}}
      >
        <FilesPanel wsId="w1" target={{ path: "big.png" }} roots={[]} />
      </SidePanel>,
    );
    await waitFor(() => expect(container.querySelector(".media-image-trigger")).not.toBeNull());
    const trigger = container.querySelector<HTMLButtonElement>(".media-image-trigger")!;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const dialog = document.body.querySelector<HTMLElement>(".media-lightbox")!;
    expect(dialog).not.toBeNull();
    expect(document.activeElement).toBe(dialog);

    // Pressing Escape on the SidePanel or lightbox must close only the lightbox.
    fireEvent.keyDown(container.querySelector(".side-panel")!, { key: "Escape" });
    expect(document.body.querySelector(".media-lightbox")).toBeNull();
    expect(closePanel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // A second Escape now closes the underlying SidePanel.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(closePanel).toHaveBeenCalledTimes(1);
  });

  it("resolves relative markdown images and videos in FilesPanel markdown preview", async () => {
    views["docs/demo.md"] = {
      kind: "text",
      path: "/w/docs/demo.md",
      size: 60,
      content: "![shot](./shot.png)\n\n![clip](./clip.mp4)\n",
      truncated: false,
    };
    const { container } = render(
      <FilesPanel wsId="w1" target={{ path: "docs/demo.md" }} roots={[]} />,
    );
    await waitFor(() => expect(container.querySelector(".md-image img")).not.toBeNull());
    expect(container.querySelector(".md-image img")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fdocs%2Fshot.png&w=960",
    );
    expect(container.querySelector("video")!.getAttribute("src")).toBe(
      "api/file/raw?ws=w1&path=%2Fw%2Fdocs%2Fclip.mp4",
    );
  });
});

describe("NotesView video & image support", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders video previews in project notes FilePreview", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ kind: "video", path: "/p/notes/walk.mp4", size: 900_000 }),
        }),
      ),
    );
    const { container } = render(
      <FilePreview
        project="p1"
        file={{ path: "notes/walk.mp4" }}
        onRef={() => {}}
        onResolve={() => {}}
        onClose={() => {}}
        editor={false}
      />,
    );
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    expect(container.querySelector("video")!.getAttribute("src")).toBe(
      "api/file/raw?project=p1&path=notes%2Fwalk.mp4",
    );
  });
});

describe("Chat message images", () => {
  it("loads chat uploaded images lazily with preview width and opens lightbox on click", () => {
    const msg: Message = {
      id: "m-img",
      kind: "user",
      agentId: null,
      content: "Look at this",
      images: [{ name: "screen.png", url: "uploads/123-abc.png" }],
      timestamp: 0,
      status: "done",
    };
    const { container } = render(<MessageItem msg={msg} agents={agents} />);
    const img = container.querySelector(".msg-images img")!;
    expect(img.getAttribute("src")).toBe("uploads/123-abc.png?w=480");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");

    fireEvent.click(container.querySelector(".msg-images .media-image-trigger")!);
    const dialog = document.body.querySelector(".media-lightbox")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe("uploads/123-abc.png?w=1600");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector(".media-lightbox")).toBeNull();
  });

  it("resolves markdown image paths via MediaUrlContext", () => {
    const { container } = render(
      <MediaUrlContext.Provider value={(s) => workspaceMediaUrl("w1", s)}>
        <MdBlock>{"![diagram](out/chart.png)"}</MdBlock>
      </MediaUrlContext.Provider>,
    );
    const img = container.querySelector(".md-image img")!;
    expect(img.getAttribute("src")).toBe("api/file/raw?ws=w1&path=out%2Fchart.png&w=960");
  });
});

describe("Mermaid diagram rendering", () => {
  beforeEach(() => {
    mermaidMock.render.mockClear();
    mermaidMock.cache.clear();
  });

  it("detects unclosed code fences accurately", () => {
    expect(hasUnclosedFence("```mermaid\ngraph TD\nA --> B")).toBe(true);
    expect(hasUnclosedFence("```mermaid\ngraph TD\nA --> B\n```")).toBe(false);
    expect(hasUnclosedFence("~~~mermaid\ngraph TD\nA --> B")).toBe(true);
    expect(hasUnclosedFence("~~~mermaid\ngraph TD\n~~~")).toBe(false);
    expect(hasUnclosedFence("plain text")).toBe(false);
  });

  it("renders mermaid fences lazily, toggles source/diagram, and expands to lightbox", async () => {
    const { container, getByText } = render(
      <MdBlock>{"```mermaid\ngraph TD\n  A --> B\n```"}</MdBlock>,
    );
    await waitFor(() => expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull());
    expect(container.querySelector(".mermaid-diagram svg")!.getAttribute("data-mermaid")).toBe(
      "ok",
    );

    // Toggle to source and back
    fireEvent.click(getByText("Source"));
    expect(container.querySelector(".mermaid-source code")!.textContent).toContain("A --> B");
    expect(container.querySelector(".mermaid-diagram")).toBeNull();
    fireEvent.click(getByText("Diagram"));
    expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull();

    // Expand to lightbox with isolated SVG id and explicit viewBox-fitted size
    fireEvent.click(getByText("Expand"));
    const dialog = document.body.querySelector(".media-lightbox")!;
    expect(dialog).not.toBeNull();
    const lbSvgWrap = dialog.querySelector(".media-lightbox-svg") as HTMLElement;
    expect(parseInt(lbSvgWrap.style.width, 10)).toBeGreaterThan(100);
    expect(parseInt(lbSvgWrap.style.height, 10)).toBeGreaterThan(80);
    expect(lbSvgWrap.querySelector("svg")!.getAttribute("id")).toBe("mmd-1-lb");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector(".media-lightbox")).toBeNull();
  });

  it("rewrites lightbox SVG ids cleanly without touching higher-numbered ids", () => {
    const out = prepareLightboxSvg(
      '<svg id="mmd-1" viewBox="0 0 600 400"><style>#mmd-1 .x{}</style><marker id="mmd-1_end"/><path marker-end="url(#mmd-1_end)" data-other="mmd-10"/></svg>',
    );
    expect(out.viewBox).toEqual({ width: 600, height: 400 });
    expect(out.svg).toContain('id="mmd-1-lb"');
    expect(out.svg).toContain("#mmd-1-lb .x");
    expect(out.svg).toContain('id="mmd-1-lb_end"');
    expect(out.svg).toContain("url(#mmd-1-lb_end)");
    expect(out.svg).toContain('data-other="mmd-10"');
  });

  it("waits for the closing fence while streaming instead of flashing syntax errors", async () => {
    const { container, rerender } = render(
      <StreamingMdBlock>{"```mermaid\ngraph TD\n  A -->"}</StreamingMdBlock>,
    );
    expect(container.querySelector(".mermaid-status")!.textContent).toContain("streaming");
    expect(container.querySelector(".mermaid-source code")!.textContent).toContain("A -->");
    await new Promise((r) => setTimeout(r, 120));
    expect(mermaidMock.render).not.toHaveBeenCalled();

    // Once the fence closes, mermaid renders
    rerender(<StreamingMdBlock>{"```mermaid\ngraph TD\n  A --> B\n```"}</StreamingMdBlock>);
    await waitFor(() => expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull());
    expect(mermaidMock.render).toHaveBeenCalledTimes(1);
  });

  it("falls back cleanly to raw source with an error message on invalid syntax", async () => {
    const { container } = render(<MdBlock>{"```mermaid\nINVALID DIAGRAM\n```"}</MdBlock>);
    await waitFor(() => expect(container.querySelector(".mermaid-error-note")).not.toBeNull());
    expect(container.querySelector(".mermaid-error-note")!.textContent).toContain(
      "Parse error on line 1",
    );
    expect(container.querySelector(".mermaid-source code")!.textContent).toContain(
      "INVALID DIAGRAM",
    );
  });
});
