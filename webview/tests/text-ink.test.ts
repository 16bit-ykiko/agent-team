import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildTextIndex,
  createTextAnchor,
  extractAnchorMarkdown,
  hitTestPaintedInk,
  measureAnchorRects,
  mergeInkStrips,
  paintInkLayers,
  resolveOffsetAtPoint,
  resolveOffsetByGeometry,
  restoreTextAnchor,
  snapToGrapheme,
  wordRangeAt,
} from "../src/chat/textInk";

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

describe("textInk engine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("indexes eligible text with virtual block/cell separators and excludes controls and KaTeX MathML", () => {
    document.body.innerHTML = `
      <div id="msg-m1" class="message">
        <div class="message-body">
          <div class="message-content">
            <p>第一段文字</p>
            <div class="code-block"><button class="copy-btn">Copy</button><pre><code class="language-ts">const x = 1;</code></pre></div>
            <table>
              <thead><tr><th>Name</th><th>Value</th></tr></thead>
              <tbody><tr><td>alpha</td><td>beta</td></tr></tbody>
            </table>
            <span class="katex"><span class="katex-mathml"><annotation>x^2</annotation></span><span class="katex-html">x²</span></span>
            <div class="step-group"><div class="step-header">Tool</div></div>
          </div>
        </div>
        <div class="ink-layer"></div>
      </div>
    `;
    const msgEl = document.getElementById("msg-m1")!;
    const idx = buildTextIndex(msgEl)!;
    expect(idx.messageId).toBe("m1");
    expect(idx.text).toContain("第一段文字\nconst x = 1;");
    expect(idx.text).toContain("Name\tValue\nalpha\tbeta");
    expect(idx.text).toContain("x²");
    expect(idx.text).not.toContain("Copy");
    expect(idx.text).not.toContain("x^2");
    expect(idx.text).not.toContain("Tool");
  });

  it("segments Chinese phrases, English words, identifiers, and grapheme clusters", () => {
    const sample = "使用 Web Worker 处理 foo_bar";
    const zh = wordRangeAt(sample, sample.indexOf("用"));
    expect(zh && sample.slice(zh.start, zh.end)).toBe("使用");

    const en = wordRangeAt(sample, sample.indexOf("ork"));
    expect(en && sample.slice(en.start, en.end)).toBe("Worker");

    const ident = wordRangeAt(sample, sample.indexOf("bar"));
    expect(ident && sample.slice(ident.start, ident.end)).toBe("foo_bar");

    const emoji = "Hi😀ok";
    // Offset 3 falls inside the surrogate pair for 😀 (indices 2..4); snap must land on a boundary.
    const snapped = snapToGrapheme(emoji, 3);
    expect([2, 4]).toContain(snapped);
  });

  it("restores anchors across prepended/streaming updates and refuses ambiguous duplicate matches", () => {
    document.body.innerHTML = `
      <div id="msg-m1" class="message">
        <div class="message-content"><p>前缀内容 使用 Web Worker 处理 后续说明</p></div>
      </div>
    `;
    const msgEl = document.getElementById("msg-m1")!;
    const idx1 = buildTextIndex(msgEl)!;
    const start = idx1.text.indexOf("使用 Web Worker");
    const anchor = createTextAnchor(idx1, start, start + "使用 Web Worker".length)!;

    // Simulate streaming update inserting extra text ahead of the anchor.
    msgEl.querySelector("p")!.textContent =
      "新增开头。前缀内容 使用 Web Worker 处理 后续说明。追加结尾";
    const idx2 = buildTextIndex(msgEl)!;
    const restored = restoreTextAnchor(idx2, anchor);
    expect(restored).not.toBeNull();
    expect(idx2.text.slice(restored!.start, restored!.end)).toBe("使用 Web Worker");

    // Duplicate exact text with identical empty/non-matching context must fail safely instead of guessing.
    msgEl.querySelector("p")!.textContent = "A 使用 Web Worker B | C 使用 Web Worker D";
    const idx3 = buildTextIndex(msgEl)!;
    const ambiguous = restoreTextAnchor(idx3, {
      ...anchor,
      start: 999,
      end: 1012,
      prefix: "unrelated",
      suffix: "unrelated",
    });
    expect(ambiguous).toBeNull();
  });

  it("extracts partial fenced code and table cell header context cleanly", () => {
    document.body.innerHTML = `
      <div id="msg-m1" class="message">
        <div class="message-content">
          <div class="code-block"><pre><code class="language-ts">const alpha = 1;\nconst beta = 2;</code></pre></div>
          <table>
            <thead><tr><th>Model</th><th>Latency</th></tr></thead>
            <tbody><tr><td>Neon</td><td>120ms</td></tr></tbody>
          </table>
        </div>
      </div>
    `;
    const idx = buildTextIndex(document.getElementById("msg-m1")!)!;
    const codeStart = idx.text.indexOf("const beta");
    const codeMd = extractAnchorMarkdown(idx, codeStart, codeStart + "const beta = 2;".length);
    expect(codeMd.markdown).toBe("```ts\nconst beta = 2;\n```");

    const cellStart = idx.text.indexOf("120ms");
    const cellMd = extractAnchorMarkdown(idx, cellStart, cellStart + "120ms".length);
    expect(cellMd.markdown).toBe("| Latency |\n| --- |\n| 120ms |");
  });

  it("falls back to geometry caret resolution when caretRangeFromPoint returns null (iOS Safari 18)", () => {
    document.body.innerHTML = `
      <div id="msg-m1" class="message">
        <div class="message-content"><p>HelloWorld</p></div>
      </div>
    `;
    const msgEl = document.getElementById("msg-m1")!;
    const p = msgEl.querySelector("p")!;
    const idx = buildTextIndex(msgEl)!;

    // Mock Range geometry: each character is 10px wide starting at x=100, y=50, height=20.
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () => {
        const s = r.startOffset;
        const e = r.endOffset;
        return [rect(100 + s * 10, 50, Math.max(10, (e - s) * 10), 20)] as unknown as DOMRectList;
      };
      r.getBoundingClientRect = () => {
        const s = r.startOffset;
        const e = r.endOffset;
        return rect(100 + s * 10, 50, Math.max(10, (e - s) * 10), 20);
      };
      return r;
    });

    Object.defineProperty(document, "elementFromPoint", {
      value: () => p,
      configurable: true,
    });
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: () => null,
      configurable: true,
    });

    const resolved = resolveOffsetAtPoint(idx, 152, 60);
    expect(resolved).not.toBeNull();
    expect(resolved!.offset).toBe(5); // 'W' starts at index 5 (x=150..160)

    const direct = resolveOffsetByGeometry(idx, 112, 60);
    expect(direct?.offset).toBe(1);

    // WebKit under -webkit-user-select: none may return the parent <p> Element at offset 0
    // instead of a Text node; resolveOffsetAtPoint must ignore it and use geometry!
    Object.defineProperty(document, "caretRangeFromPoint", {
      value: () => {
        const r = origCreateRange();
        r.setStart(p, 0);
        r.setEnd(p, 0);
        return r;
      },
      configurable: true,
    });
    expect(resolveOffsetAtPoint(idx, 152, 60)?.offset).toBe(5);
  });

  it("clamps y into nearest wrapped line box so line-height gaps never jump to line edges", () => {
    document.body.innerHTML = `
      <div id="msg-m1" class="message">
        <div class="message-content"><p>0123456789abcdefghij</p></div>
      </div>
    `;
    const msgEl = document.getElementById("msg-m1")!;
    const p = msgEl.querySelector("p")!;
    const idx = buildTextIndex(msgEl)!;

    // Simulate 2 wrapped lines: indices 0..9 at y=50..68, indices 10..19 at y=72..90 (4px gap at y=69..71).
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () => {
        const s = r.startOffset;
        const e = r.endOffset;
        const out: DOMRect[] = [];
        if (s < 10) {
          const end1 = Math.min(e, 10);
          out.push(rect(100 + s * 10, 50, Math.max(10, (end1 - s) * 10), 18));
        }
        if (e > 10) {
          const start2 = Math.max(s, 10) - 10;
          const end2 = e - 10;
          out.push(rect(100 + start2 * 10, 72, Math.max(10, (end2 - start2) * 10), 18));
        }
        return out as unknown as DOMRectList;
      };
      r.getBoundingClientRect = () => r.getClientRects()[0] ?? rect(0, 0, 0, 0);
      return r;
    });

    Object.defineProperty(document, "elementFromPoint", {
      value: () => p,
      configurable: true,
    });

    // y=69 is inside the 4px gap between line 1 (bottom=68) and line 2 (top=72), at x=142 (index 4).
    const gapHit = resolveOffsetByGeometry(idx, 142, 69);
    expect(gapHit?.offset).toBe(4);
  });

  it("merges same-line strips, filters zero-width WebKit rects, clips horizontal scroll wrappers, and paints without mutating Markdown DOM", () => {
    const td1 = document.createElement("td");
    const td2 = document.createElement("td");
    const merged = mergeInkStrips([
      { left: 10, top: 20, width: 30, height: 18, surface: "prose", cell: null },
      { left: 41, top: 21, width: 25, height: 18, surface: "prose", cell: null },
      // Different table cells must NOT merge across boundary.
      { left: 10, top: 60, width: 30, height: 18, surface: "prose", cell: td1 },
      { left: 41, top: 60, width: 30, height: 18, surface: "prose", cell: td2 },
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ left: 10, width: 56 });

    document.body.innerHTML = `
      <div class="messages">
        <div id="msg-m1" class="message">
          <div class="message-body">
            <div class="message-content">
              <div class="table-scroll-wrapper"><p>Clipped text</p></div>
            </div>
          </div>
          <div class="ink-layer"></div>
        </div>
      </div>
    `;
    const container = document.querySelector(".messages")!;
    const msgEl = document.getElementById("msg-m1")!;
    const layer = msgEl.querySelector(".ink-layer")!;
    const scrollWrap = msgEl.querySelector(".table-scroll-wrapper")!;
    const p = msgEl.querySelector("p")!;
    const beforeHtml = msgEl.querySelector(".message-body")!.innerHTML;

    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(rect(10, 20, 300, 100));
    vi.spyOn(scrollWrap, "getBoundingClientRect").mockReturnValue(rect(20, 20, 100, 40));

    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, "createRange").mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [
          rect(0, 0, 0, 18), // zero-width Safari bug rect -> discarded
          rect(30, 30, 150, 18), // extends to x=180, clipped by scrollWrap right=120 -> width 90
        ] as unknown as DOMRectList;
      return r;
    });

    const idx = buildTextIndex(msgEl)!;
    const strips = measureAnchorRects(layer, idx, 0, idx.text.length);
    expect(strips).toHaveLength(1);
    // Relative to layer.left=10: left=20 (30-10) minus 1px pad = 19, width=90 plus 2px pad = 92
    expect(strips[0].left).toBe(19);
    expect(strips[0].width).toBe(92);

    const anchor = createTextAnchor(idx, 0, idx.text.length)!;
    const hits = paintInkLayers(container, [
      { key: "k1", messageId: "m1", intent: "adopt", anchor },
    ]);
    expect(layer.querySelectorAll(".ink-strip")).toHaveLength(1);
    expect(layer.querySelector(".ink-strip")?.getAttribute("data-intent")).toBe("adopt");
    // Markdown DOM is 100% untouched!
    expect(msgEl.querySelector(".message-body")!.innerHTML).toBe(beforeHtml);
    expect(p.childNodes).toHaveLength(1);

    expect(hitTestPaintedInk(hits, 50, 38)?.key).toBe("k1");
    expect(hitTestPaintedInk(hits, 250, 38)).toBeNull();
  });
});
