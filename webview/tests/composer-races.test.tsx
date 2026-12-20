import { MessageBoundary } from "../src/chat/messages";
import { uploadImage } from "../src/composer/imageUpload";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { StrictMode } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { App } from "../src/App";
import { FakeSocket, message, openWorkspaces } from "./fakeSocket";

const input = () => document.querySelector("textarea")!;
const click = (selector: string) => fireEvent.click(document.querySelector(selector)!);
const edit = (value: string, caret = value.length) =>
  fireEvent.change(input(), { target: { value, selectionStart: caret, selectionEnd: caret } });
const key = (key: string) => fireEvent.keyDown(input(), { key });
const select = (id: string) =>
  fireEvent.click(
    [...document.querySelectorAll(".task-name-text")].find(
      (el) => el.firstChild?.textContent === id,
    )!,
  );
const image = (name: string) =>
  fireEvent.change(document.querySelector("input[type=file]")!, {
    target: { files: [new File(["image"], name, { type: "image/png" })] },
  });
const pickMsg = (id: string) => {
  click(`#msg-${id} .message-content p`);
};
const attach = (id: string) => {
  click(".btn-pick-toggle");
  pickMsg(id);
  click(".pick-count-btn");
  click(".pick-btn-attach");
};
const expandAttached = () => {
  if (!document.querySelector(".attached-picks-list")) click(".attached-picks-summary");
};
const revoke = vi.fn();
let socket: FakeSocket;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.instances = [];
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  let seq = 0;
  revoke.mockClear();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL() {
        return "blob:" + ++seq;
      }
      static revokeObjectURL = revoke;
    },
  );
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  socket = openWorkspaces();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("retains each workspace's quote, picks and previews until removal or deletion", () => {
  edit("note");
  image("one.png");
  image("two.png");
  click("#msg-m20 .btn-quote");
  attach("m20");
  select("beta");
  expect(input().value).toBe("");
  expect(document.querySelector(".image-preview-strip,.quote-bar,.attached-picks-bar")).toBeNull();
  expect(revoke).not.toHaveBeenCalled();
  image("three.png");
  select("alpha");
  expect(input().value).toBe("note");
  expect(document.querySelector(".quote-bar")?.textContent).toContain("text 20");
  expandAttached();
  expect(document.querySelectorAll(".attached-pick-chip")).toHaveLength(1);
  expect(
    [...document.querySelectorAll(".image-preview-item img")].map((el) => el.getAttribute("alt")),
  ).toEqual(["one.png", "two.png"]);
  click(".image-preview-remove");
  expect(revoke.mock.calls).toEqual([["blob:1"]]);
  select("beta");
  socket.receive({ type: "workspace_deleted", workspaceId: "alpha" });
  expect(revoke.mock.calls).toEqual([["blob:1"], ["blob:2"]]);
  expect(document.querySelector(".image-preview-item img")?.getAttribute("alt")).toBe("three.png");
});
it("preserves edits and added attachments after a delayed pong in another workspace", async () => {
  edit("first");
  attach("m20");
  click("#msg-m20 .btn-quote");
  fireEvent(window, new Event("online"));
  expect(socket.frames().at(-1)).toEqual({ type: "ping" });
  click(".btn-primary-slot");
  edit("second");
  attach("m21");
  click("#msg-m21 .btn-quote");
  image("extra.png");
  select("beta");
  edit("third");
  await act(async () => {
    socket.receive({ type: "pong" });
    await Promise.resolve();
  });
  expect(socket.frames().filter((f) => f.type === "send_message")).toMatchObject([
    {
      workspaceId: "alpha",
      quote: { messageId: "m20" },
    },
  ]);
  expect(socket.frames().find((f) => f.type === "send_message")?.content).toContain("first");
  expect(input().value).toBe("third");
  select("alpha");
  expect(input().value).toBe("second");
  expect(document.querySelector(".quote-bar")?.textContent).toContain("text 21");
  expandAttached();
  expect(document.querySelector(".attached-picks-list")?.textContent).toContain("text 21");
  expect(document.querySelectorAll(".attached-pick-chip")).toHaveLength(1);
  expect(document.querySelector(".image-preview-item img")?.getAttribute("alt")).toBe("extra.png");
});
it("treats retyping the same text during a pending send as a new revision", async () => {
  edit("one");
  fireEvent(window, new Event("online"));
  key("Enter");
  edit("");
  edit("one");
  await act(async () => {
    socket.receive({ type: "pong" });
    await Promise.resolve();
  });
  expect(input().value).toBe("one");
});
it("uploads JPEG bytes with an ASCII .jpg header and keeps the original display name", async () => {
  vi.stubGlobal(
    "Image",
    class {
      width = 2;
      height = 2;
      onload?: () => void;
      set src(_value: string) {
        this.onload?.();
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) =>
    cb(new Blob(["jpeg"], { type })),
  );
  let finish!: () => void;
  const fetch = vi.fn(
    (_url: string, _options: RequestInit) =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            ok: true,
            json: () => Promise.resolve({ name: "transport.jpg", url: "uploads/a.jpg" }),
          });
      }),
  );
  vi.stubGlobal("fetch", fetch);
  image("分镜.png");
  edit("first");
  await act(async () => {
    click(".btn-primary-slot");
    await Promise.resolve();
  });
  const options = fetch.mock.calls[0][1];
  const headers = new Headers(options.headers);
  expect(headers.get("X-Filename")).toMatch(/^[!-~]+\.jpg$/);
  expect(headers.get("Content-Type")).toBe("image/jpeg");
  expect((options.body as Blob).type).toBe("image/jpeg");
  image("more.png");
  select("beta");
  image("other.png");
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  expect(socket.frames().find((f) => f.type === "send_message")).toMatchObject({
    workspaceId: "alpha",
    images: [{ name: "分镜.png", url: "uploads/a.jpg" }],
  });
  expect(document.querySelector(".image-preview-item img")?.getAttribute("alt")).toBe("other.png");
  select("alpha");
  expect(input().value).toBe("");
  expect(document.querySelectorAll(".image-preview-item")).toHaveLength(1);
  expect(document.querySelector(".image-preview-item img")?.getAttribute("alt")).toBe("more.png");
  expect(revoke.mock.calls).toEqual([["blob:2"], ["blob:1"]]);
});
it("replaces just the mention at the caret and targets the completed name until sent", async () => {
  edit("ask @Bo please keep @Alice", 7);
  key("Tab");
  expect(input().value).toBe("ask @Bob please keep @Alice");
  expect(input().selectionStart).toBe(9);
  expect(input().selectionEnd).toBe(9);
  expect(document.querySelector(".btn-primary-slot")?.getAttribute("title")).toBe("Send to Bob");
  edit("@Bob hello");
  await act(async () => {
    key("Enter");
    await Promise.resolve();
  });
  expect(input().value).toBe("");
  expect(document.querySelector(".btn-primary-slot")?.getAttribute("title")).toBe("Send to Alice");
});
it("clamps the highlighted mention and command when choices disappear", () => {
  edit("@");
  key("ArrowDown");
  socket.receive({ type: "agent_removed", workspaceId: "alpha", agentId: "Bob" });
  expect(document.querySelector(".mention-item.active")?.textContent).toContain("Alice");
  key("Enter");
  expect(input().value).toBe("@Alice ");
  edit("/");
  key("ArrowDown");
  socket.receive({ type: "commands_update", commands: [{ name: "model" }] });
  expect(document.querySelector(".command-item.active")?.textContent).toContain("model");
  key("Tab");
  expect(input().value).toBe("/model ");
});
it("clears the original attached item after reselecting it for direct send", async () => {
  attach("m20");
  click(".btn-pick-toggle");
  click(".pick-count-btn");
  click(".pick-tray-btn-remove");
  pickMsg("m20");
  await act(async () => {
    click(".pick-btn-send");
    await Promise.resolve();
  });
  expect(socket.frames().find((f) => f.type === "send_message")?.content).toContain("text 20");
  expect(document.querySelector(".attached-picks-bar")).toBeNull();
});
it("removes already sent picks from a selection opened during the probe", async () => {
  attach("m20");
  fireEvent(window, new Event("online"));
  click(".btn-primary-slot");
  click(".btn-pick-toggle");
  pickMsg("m21");
  await act(async () => {
    socket.receive({ type: "pong" });
    await Promise.resolve();
  });
  click(".pick-count-btn");
  click(".pick-btn-attach");
  expandAttached();
  expect(document.querySelectorAll(".attached-pick-chip")).toHaveLength(1);
  expect(document.querySelector(".attached-picks-list")?.textContent).toContain("text 21");
});
it("updates the completion token when the user moves the caret", () => {
  edit("ask @Bo now @Al");
  input().focus();
  input().setSelectionRange(7, 7);
  fireEvent.select(input());
  key("Tab");
  expect(input().value).toBe("ask @Bob now @Al");
});
it("does not render settled message boundaries while typing", () => {
  const renders = vi.spyOn(MessageBoundary.prototype, "render");
  socket.receive({
    type: "workspace_messages",
    workspaceId: "alpha",
    messages: Array.from({ length: 100 }, (_, i) => message(i)),
    hasMore: false,
  });
  expect(renders.mock.calls.length).toBeGreaterThanOrEqual(100);
  renders.mockClear();
  for (let i = 1; i <= 10; i++) edit("a".repeat(i));
  expect(input().value).toBe("a".repeat(10));
  expect(renders.mock.calls.length).toBe(0);
});
it.each([true, false])(
  "clears direct picks attached before pong unless newly reselected (%s)",
  async (reselect) => {
    click(".btn-pick-toggle");
    pickMsg("m20");
    fireEvent(window, new Event("online"));
    click(".pick-btn-send");
    if (reselect) {
      click(".pick-count-btn");
      click(".pick-tray-btn-remove");
      pickMsg("m20");
    }
    pickMsg("m21");
    click(".pick-count-btn");
    click(".pick-btn-attach");
    await act(async () => {
      socket.receive({ type: "pong" });
      await Promise.resolve();
    });
    expect(socket.frames().find((f) => f.type === "send_message")?.content).toContain("text 20");
    expandAttached();
    expect(document.querySelectorAll(".attached-pick-chip")).toHaveLength(reselect ? 2 : 1);
    expect(document.querySelector(".attached-picks-list")?.textContent).toContain("text 21");
  },
);
it.each(["workspace", "focus", "refocus"])(
  "discards a delayed Mac paste after a %s change",
  async (change) => {
    const readText = vi.fn(() => Promise.resolve("private"));
    vi.stubGlobal("navigator", { platform: "MacIntel", clipboard: { readText } });
    document.execCommand = vi.fn(() => false);
    try {
      const target = input();
      target.focus();
      fireEvent.keyDown(target, { key: "v", ctrlKey: true });
      expect(readText).toHaveBeenCalledOnce();
      if (change === "workspace") {
        select("beta");
        expect(input()).toBe(target);
        target.focus();
      } else {
        fireEvent.click(document.querySelector('[aria-label="Search messages"]')!);
        document.querySelector<HTMLInputElement>(".search-bar input")!.focus();
      }
      if (change === "refocus") target.focus();
      await act(async () => {
        await Promise.resolve();
      });
      expect((document.activeElement as HTMLInputElement).value).toBe("");
      expect(target.value).toBe("");
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  },
);
it("uses a clean PNG suffix after compression fails", async () => {
  vi.stubGlobal(
    "Image",
    class {
      onerror?: () => void;
      set src(_value: string) {
        this.onerror?.();
      }
    },
  );
  const fetch = vi.fn((_url: string, _options: RequestInit) =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ url: "uploads/a.png" }) }),
  );
  vi.stubGlobal("fetch", fetch);
  const name = "scan.png copy";
  expect(await uploadImage(new File(["image"], name, { type: "image/png" }))).toEqual({
    name,
    url: "uploads/a.png",
  });
  expect(new Headers(fetch.mock.calls[0][1].headers).get("X-Filename")).toMatch(
    /^[a-zA-Z0-9_-]+\.png$/,
  );
});

it.each(["text", "image", "quote", "attached", "selected", "composition", "send"])(
  "guards manual reload during %s across the composer",
  (kind) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    if (kind === "text") edit("draft");
    if (kind === "image") image("unsent.png");
    if (kind === "quote") click("#msg-m20 .btn-quote");
    if (kind === "attached") attach("m20");
    if (kind === "selected") {
      click(".btn-pick-toggle");
      pickMsg("m20");
    } else if (kind === "composition") fireEvent.compositionStart(input());
    else if (kind === "send") {
      edit("sending");
      fireEvent(window, new Event("online"));
      click(".btn-primary-slot");
    } else select("beta");
    fireEvent(window, new Event("ui:reload"));
    if (["composition", "send"].includes(kind)) expect(alert).toHaveBeenCalledTimes(1);
    else expect(confirm).toHaveBeenCalledTimes(1);
  },
);
