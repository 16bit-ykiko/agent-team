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
import { MediaLightbox, prepareLightboxSvg } from "../src/media/MediaLightbox";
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

  it("supports synchronous rAF-coalesced touch gestures, wall-safe clamping, SVG stability, and desktop pointer/wheel rules", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = () => {
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()!(performance.now());
      });
    };

    // Helper to mock realistic stage (390x662 -> inner 358x630) & media (358x240) geometry.
    const mockGeometry = (
      stage: HTMLElement,
      media: HTMLElement,
      { stageLeft = 0, stageTop = 50, stageW = 390, stageH = 662, baseW = 358, baseH = 240 } = {},
    ) => {
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
        left: stageLeft,
        top: stageTop,
        width: stageW,
        height: stageH,
        right: stageLeft + stageW,
        bottom: stageTop + stageH,
        x: stageLeft,
        y: stageTop,
        toJSON: () => ({}),
      });
      Object.defineProperty(stage, "clientWidth", { value: stageW, configurable: true });
      Object.defineProperty(stage, "clientHeight", { value: stageH, configurable: true });
      Object.defineProperty(media, "offsetWidth", { value: baseW, configurable: true });
      Object.defineProperty(media, "offsetHeight", { value: baseH, configurable: true });
    };

    const mkTouch = (target: EventTarget, id: number, x: number, y: number) => ({
      identifier: id,
      target,
      clientX: x,
      clientY: y,
    });
    const sendTouch = (
      target: EventTarget,
      type: string,
      touches: Array<{ identifier: number; target: EventTarget; clientX: number; clientY: number }>,
      changed = touches,
    ) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "touches", { value: touches });
      Object.defineProperty(ev, "changedTouches", { value: changed });
      target.dispatchEvent(ev);
      return ev;
    };

    // --- P0: Mermaid SVG node must NOT detach mid-gesture during panning ---
    const onCloseSvg = vi.fn();
    const svgView = render(
      <MediaLightbox
        item={{
          kind: "svg",
          title: "Mermaid diagram",
          svg: '<svg id="mmd-9" viewBox="0 0 800 500"><text id="node-a">Hello</text></svg>',
        }}
        onClose={onCloseSvg}
      />,
    );
    const svgStage = document.body.querySelector<HTMLElement>(".media-lightbox-stage")!;
    const svgContent = document.body.querySelector<HTMLElement>(".media-lightbox-content")!;
    const svgWrap = document.body.querySelector<HTMLElement>(".media-lightbox-svg")!;
    const textEl = svgWrap.querySelector("text")!;
    mockGeometry(svgStage, svgWrap, { baseW: 358, baseH: 300 });

    fireEvent.click(document.body.querySelector('[aria-label="Zoom in"]')!); // 125%
    fireEvent.click(document.body.querySelector('[aria-label="Zoom in"]')!); // 156.3%
    fireEvent.click(document.body.querySelector('[aria-label="Zoom in"]')!); // ~195%

    // Dispatch successive touch events on the exact SVG <text> node: must stay connected & pan continuously!
    act(() => {
      sendTouch(textEl, "touchstart", [mkTouch(textEl, 1, 180, 300)]);
      sendTouch(textEl, "touchmove", [mkTouch(textEl, 1, 200, 300)]);
      sendTouch(textEl, "touchmove", [mkTouch(textEl, 1, 220, 300)]);
      sendTouch(textEl, "touchmove", [mkTouch(textEl, 1, 240, 300)]);
      sendTouch(textEl, "touchend", [], [mkTouch(textEl, 1, 240, 300)]);
    });
    flushRaf();
    expect(textEl.isConnected).toBe(true);
    expect(svgWrap.querySelector("text")).toBe(textEl);
    expect(svgContent.style.transform).toContain("translate3d(60px, 0px, 0)");
    svgView.unmount();

    // --- P1 & P2: Image lightbox comprehensive gesture verification ---
    const onClose = vi.fn();
    const imgView = render(
      <MediaLightbox
        item={{
          kind: "image",
          src: "api/file/raw?ws=w1&path=big.png&w=1600",
          originalSrc: "api/file/raw?ws=w1&path=big.png",
          alt: "Big",
          size: 4_000_000,
        }}
        onClose={onClose}
      />,
    );
    const dialog = document.body.querySelector<HTMLElement>(".media-lightbox")!;
    const stage = dialog.querySelector<HTMLElement>(".media-lightbox-stage")!;
    const content = dialog.querySelector<HTMLElement>(".media-lightbox-content")!;
    const img = dialog.querySelector<HTMLElement>("img")!;
    // Inner stage = 358x630; media = 358x500 -> at 200%, maxX = (716-358)/2 = 179, maxY = (1000-630)/2 = 185.
    mockGeometry(stage, img, { baseW: 358, baseH: 500 });

    // 1. Single-act pinch -> lift 1 finger -> immediate pan (tests synchronous ref handoff + rAF coalescing).
    const startRafCount = rafSpy.mock.calls.length;
    let pinchEv!: Event;
    act(() => {
      // Stage center is (195, 381). Pinch midpoint is (195, 381) -> 100% -> 200%, then shift right +20, then 1-finger pan +10.
      sendTouch(img, "touchstart", [mkTouch(img, 1, 145, 381), mkTouch(img, 2, 245, 381)]);
      pinchEv = sendTouch(img, "touchmove", [mkTouch(img, 1, 115, 381), mkTouch(img, 2, 315, 381)]); // dist 100->200, mid 195->215 => x=+20
      sendTouch(img, "touchend", [mkTouch(img, 1, 115, 381)], [mkTouch(img, 2, 315, 381)]);
      sendTouch(img, "touchmove", [mkTouch(img, 1, 125, 381)]); // +10 -> total x = +30 (no jump back!)
      sendTouch(img, "touchend", [], [mkTouch(img, 1, 125, 381)]);
    });
    expect(pinchEv.defaultPrevented).toBe(true);
    // Multiple moves within one tick coalesced into at most one rAF write.
    expect(rafSpy.mock.calls.length - startRafCount).toBe(1);
    flushRaf();
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("200%");
    expect(content.style.transform).toBe("translate3d(30px, 0px, 0) scale(2)");

    // 2. Sequential pinch release followed by one tap must NOT reset zoom!
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 3, 125, 381)]);
      sendTouch(img, "touchend", [], [mkTouch(img, 3, 125, 381)]);
    });
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("200%");

    // 3. Wall sticking: overshoot right wall (+179) by 100px, then reverse 1px -> immediately moves to +178!
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 4, 100, 381)]);
      sendTouch(img, "touchmove", [mkTouch(img, 4, 350, 381)]); // +250 -> clamped at 179
      sendTouch(img, "touchmove", [mkTouch(img, 4, 349, 381)]); // -1 -> immediately 178!
      sendTouch(img, "touchend", [], [mkTouch(img, 4, 349, 381)]);
    });
    flushRaf();
    expect(content.style.transform).toBe("translate3d(178px, 0px, 0) scale(2)");

    // 4. Third finger added mid-pinch must not freeze movement.
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 10, 145, 381), mkTouch(img, 11, 245, 381)]);
      sendTouch(
        img,
        "touchstart",
        [mkTouch(img, 10, 145, 381), mkTouch(img, 11, 245, 381), mkTouch(img, 12, 200, 200)],
        [mkTouch(img, 12, 200, 200)],
      );
      sendTouch(img, "touchmove", [
        mkTouch(img, 10, 120, 381),
        mkTouch(img, 11, 270, 381),
        mkTouch(img, 12, 200, 200),
      ]); // dist 100 -> 150 => scale 2 -> 3
      sendTouch(
        img,
        "touchend",
        [],
        [mkTouch(img, 10, 120, 381), mkTouch(img, 11, 270, 381), mkTouch(img, 12, 200, 200)],
      );
    });
    flushRaf();
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("300%");

    // 5. Zoomed mouse click on image must NOT close viewer, and mouse wall overshoot reverses in 1px!
    fireEvent.pointerDown(img, {
      pointerId: 20,
      pointerType: "mouse",
      button: 0,
      clientX: 195,
      clientY: 381,
    });
    fireEvent.pointerUp(img, {
      pointerId: 20,
      pointerType: "mouse",
      button: 0,
      clientX: 195,
      clientY: 381,
    });
    expect(onClose).not.toHaveBeenCalled();

    // 6. Touch double-tap resets to 100%, and a follow-up synthesized dblclick does NOT re-zoom to 250%!
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 30, 195, 381)]);
      sendTouch(img, "touchend", [], [mkTouch(img, 30, 195, 381)]);
      sendTouch(img, "touchstart", [mkTouch(img, 31, 196, 382)]);
      sendTouch(img, "touchend", [], [mkTouch(img, 31, 196, 382)]);
    });
    fireEvent.doubleClick(img, { clientX: 196, clientY: 382 });
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("100%");

    // 7. Horizontal wheel (deltaY = 0) must preserve scale.
    fireEvent.wheel(stage, { deltaX: 60, deltaY: 0 });
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("100%");

    // 8. Deliberate 80% button zoom survives touch tap (no unintended rebound to 100%).
    fireEvent.click(dialog.querySelector('[aria-label="Zoom out"]')!);
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("80%");
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 40, 195, 381)]);
      sendTouch(img, "touchend", [], [mkTouch(img, 40, 195, 381)]);
    });
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("80%");

    // 9. Pinch undershoot below 100% rebounds cleanly back to 100% on release.
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 41, 100, 381), mkTouch(img, 42, 300, 381)]);
      sendTouch(img, "touchmove", [mkTouch(img, 41, 140, 381), mkTouch(img, 42, 260, 381)]);
      sendTouch(img, "touchend", [], [mkTouch(img, 41, 140, 381), mkTouch(img, 42, 260, 381)]);
    });
    expect(dialog.querySelector(".media-lb-pct")!.textContent).toBe("100%");

    // 10. Short aborted dismiss drag (no click) followed by backdrop tap immediately closes viewer.
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 50, 195, 381)]);
      sendTouch(img, "touchmove", [mkTouch(img, 50, 195, 405)]); // +24px (< 30px flick & < threshold)
      sendTouch(img, "touchend", [], [mkTouch(img, 50, 195, 405)]);
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      sendTouch(stage, "touchstart", [mkTouch(stage, 51, 10, 60)]);
      sendTouch(stage, "touchend", [], [mkTouch(stage, 51, 10, 60)]);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 11. Fast downward flick (>30px, high velocity) dismisses immediately.
    act(() => {
      sendTouch(img, "touchstart", [mkTouch(img, 52, 195, 381)]);
      sendTouch(img, "touchmove", [mkTouch(img, 52, 195, 425)]); // +44px fast flick
      sendTouch(img, "touchend", [], [mkTouch(img, 52, 195, 425)]);
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    imgView.unmount();
    rafSpy.mockRestore();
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
