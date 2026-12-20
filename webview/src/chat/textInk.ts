import { selectionToMarkdown } from "./clipboard";

export type Intent = "ask" | "adopt" | "fix";

export interface TextAnchor {
  messageId: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  blockPath?: string;
}

export interface TextRun {
  node: Text;
  start: number;
  end: number;
  block: Element | null;
  cell: Element | null;
  surface: "prose" | "code" | "table-head";
}

export interface TextIndex {
  messageId: string;
  root: Element;
  text: string;
  runs: TextRun[];
}

export interface InkStripRect {
  left: number;
  top: number;
  width: number;
  height: number;
  surface: "prose" | "code" | "table-head";
  cell: Element | null;
}

export interface InkOverlayItem {
  key: string;
  messageId: string;
  intent: Intent;
  anchor?: TextAnchor;
  blockPath?: string | null;
  regionRect?: { left: number; top: number; width: number; height: number };
  wholeMessage?: boolean;
  editing?: boolean;
  live?: boolean;
}

export interface PaintedHit {
  key: string;
  messageId: string;
  rects: Array<{ left: number; top: number; right: number; bottom: number }>;
}

const CONTEXT_LEN = 24;
const SAME_LINE_Y_TOL = 2;
const SAME_LINE_H_TOL = 3;
const SAME_LINE_GAP = 4;
const STRIP_PAD_X = 1;
const STRIP_PAD_Y = 0.5;

export const INK_EXCLUDED_SELECTOR = [
  ".copy-btn",
  ".code-card-bar",
  ".code-card-actions",
  ".mermaid-bar",
  ".mermaid-actions",
  ".media-meta-bar",
  ".md-heading-anchor",
  ".step-group",
  ".subagent-item",
  ".banner",
  ".forward-ref",
  ".message-status",
  ".working-indicator",
  ".history-hint",
  ".ink-layer",
  "annotation",
  ".katex-mathml",
  "script",
  "style",
  "button:not(.media-image-trigger)",
  "input",
  "textarea",
  "select",
].join(", ");

const BLOCK_TAGS = new Set([
  "P",
  "LI",
  "TD",
  "TH",
  "PRE",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "DT",
  "DD",
  "FIGCAPTION",
]);

const INTER_BLOCK_CONTAINERS = new Set([
  "DIV",
  "SECTION",
  "ARTICLE",
  "BLOCKQUOTE",
  "UL",
  "OL",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
]);

let cachedWordSegmenter: Intl.Segmenter | null | undefined;
let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
  if (cachedWordSegmenter !== undefined) return cachedWordSegmenter;
  cachedWordSegmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "word" })
      : null;
  return cachedWordSegmenter;
}

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  cachedGraphemeSegmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "grapheme" })
      : null;
  return cachedGraphemeSegmenter;
}

function closestBlockOf(el: Element, root: Element): Element | null {
  let cur: Element | null = el;
  while (cur && cur !== root) {
    if (BLOCK_TAGS.has(cur.tagName)) return cur;
    cur = cur.parentElement;
  }
  return root;
}

function surfaceOf(el: Element): "prose" | "code" | "table-head" {
  if (el.closest("pre, code")) return "code";
  if (el.closest("th")) return "table-head";
  return "prose";
}

export function buildTextIndex(msgEl: Element): TextIndex | null {
  const root = msgEl.querySelector(".message-content");
  if (!root) return null;
  const messageId = msgEl.id.startsWith("msg-") ? msgEl.id.slice(4) : msgEl.id;
  const runs: TextRun[] = [];
  let text = "";
  let prevBlock: Element | null = null;
  let prevRow: Element | null = null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const value = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (value.length > 0 && parent && !parent.closest(INK_EXCLUDED_SELECTOR)) {
      const inPre = Boolean(parent.closest("pre"));
      const skipInterBlockWs =
        !inPre && !value.trim() && INTER_BLOCK_CONTAINERS.has(parent.tagName);
      if (!skipInterBlockWs) {
        const block = closestBlockOf(parent, root);
        const cell = parent.closest("td, th");
        const row = cell?.closest("tr") ?? null;
        if (prevBlock && block !== prevBlock) {
          text += prevRow && row && prevRow === row ? "\t" : "\n";
        }
        const start = text.length;
        text += value;
        runs.push({
          node: textNode,
          start,
          end: text.length,
          block,
          cell,
          surface: surfaceOf(parent),
        });
        prevBlock = block;
        prevRow = row;
      }
    }
    node = walker.nextNode();
  }
  return { messageId, root, text, runs };
}

export function snapToGrapheme(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.round(offset)));
  const seg = getGraphemeSegmenter();
  if (!seg || text.length === 0) return clamped;
  const winStart = Math.max(0, clamped - 16);
  const winEnd = Math.min(text.length, clamped + 16);
  const slice = text.slice(winStart, winEnd);
  const local = clamped - winStart;
  let best = 0;
  let bestDist = local;
  for (const part of seg.segment(slice)) {
    const start = part.index;
    const end = start + part.segment.length;
    if (local >= start && local <= end) {
      return winStart + (local - start <= end - local ? start : end);
    }
    const d = Math.abs(local - end);
    if (d < bestDist) {
      bestDist = d;
      best = end;
    }
  }
  return winStart + best;
}

export function wordRangeAt(text: string, offset: number): { start: number; end: number } | null {
  if (!text.length) return null;
  const pos = Math.max(0, Math.min(text.length, offset));
  let lineStart = text.lastIndexOf("\n", Math.max(0, pos - 1));
  const tabBefore = text.lastIndexOf("\t", Math.max(0, pos - 1));
  lineStart = Math.max(lineStart, tabBefore) + 1;
  let lineEnd = text.length;
  const nextNl = text.indexOf("\n", pos);
  const nextTab = text.indexOf("\t", pos);
  if (nextNl >= 0) lineEnd = Math.min(lineEnd, nextNl);
  if (nextTab >= 0) lineEnd = Math.min(lineEnd, nextTab);

  const slice = text.slice(lineStart, lineEnd);
  if (!slice.trim()) return null;
  const localPos = Math.max(0, Math.min(slice.length, pos - lineStart));
  const seg = getWordSegmenter();
  if (!seg) {
    const left = slice.slice(0, localPos).search(/\S+$/);
    const rightMatch = slice.slice(localPos).match(/^\S+/);
    const s = left >= 0 ? left : localPos;
    const e = rightMatch ? localPos + rightMatch[0].length : localPos;
    return e > s ? { start: lineStart + s, end: lineStart + e } : null;
  }

  const segments = [...seg.segment(slice)];
  let wordLikeBest: { start: number; end: number; dist: number } | null = null;
  let fallbackBest: { start: number; end: number; dist: number } | null = null;

  for (const part of segments) {
    const s = part.index;
    const e = s + part.segment.length;
    if (!part.segment.trim()) continue;
    const dist = localPos < s ? s - localPos : localPos > e ? localPos - e : 0;
    if (part.isWordLike) {
      if (localPos >= s && localPos < e) {
        return { start: lineStart + s, end: lineStart + e };
      }
      if (!wordLikeBest || dist < wordLikeBest.dist) {
        wordLikeBest = { start: s, end: e, dist };
      }
    } else if (!fallbackBest || dist < fallbackBest.dist) {
      fallbackBest = { start: s, end: e, dist };
    }
  }
  const chosen = wordLikeBest ?? fallbackBest;
  return chosen ? { start: lineStart + chosen.start, end: lineStart + chosen.end } : null;
}

export function offsetToDomPoint(
  index: TextIndex,
  offset: number,
  preferStart = true,
): { node: Text; offset: number } | null {
  const { runs } = index;
  if (!runs.length) return null;
  const target = Math.max(0, Math.min(index.text.length, offset));
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const run = runs[mid];
    if (target < run.start) {
      hi = mid - 1;
    } else if (target > run.end) {
      lo = mid + 1;
    } else {
      if (
        target === run.end &&
        preferStart &&
        mid + 1 < runs.length &&
        runs[mid + 1].start === target
      ) {
        return { node: runs[mid + 1].node, offset: 0 };
      }
      return { node: run.node, offset: target - run.start };
    }
  }
  if (preferStart && lo < runs.length) return { node: runs[lo].node, offset: 0 };
  if (hi >= 0) {
    const run = runs[hi];
    return { node: run.node, offset: run.end - run.start };
  }
  return { node: runs[0].node, offset: 0 };
}

export function domPointToOffset(index: TextIndex, node: Node, nodeOffset: number): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const run = index.runs.find((r) => r.node === node);
    if (!run) return null;
    const clamped = Math.max(0, Math.min(run.end - run.start, nodeOffset));
    return run.start + clamped;
  }
  if (node instanceof Element && index.root.contains(node)) {
    const child = node.childNodes[nodeOffset] ?? node.childNodes[nodeOffset - 1] ?? node;
    for (const run of index.runs) {
      if (child === run.node || child.contains(run.node)) {
        return nodeOffset >= node.childNodes.length ? run.end : run.start;
      }
    }
  }
  return null;
}

function pointRectDist(
  x: number,
  y: number,
  r: { left: number; top: number; right: number; bottom: number },
): number {
  const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
  const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
  return dy * 4 + dx;
}

function resolveOffsetInRun(run: TextRun, x: number, y: number): { offset: number; dist: number } {
  const text = run.node.nodeValue ?? "";
  const len = text.length;
  if (len === 0) return { offset: run.start, dist: Number.POSITIVE_INFINITY };
  const range = document.createRange();
  const seg = getGraphemeSegmenter();
  const boundaries = [0];
  if (seg) {
    for (const part of seg.segment(text)) {
      boundaries.push(part.index + part.segment.length);
    }
  } else {
    for (let i = 1; i <= len; i++) boundaries.push(i);
  }

  let lo = 0;
  let hi = boundaries.length - 2;
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;

  const measureAt = (idx: number) => {
    const a = boundaries[idx];
    const b = boundaries[idx + 1];
    range.setStart(run.node, a);
    range.setEnd(run.node, b);
    const rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
    let chosen: DOMRect | null = null;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.width > 0 || r.height > 0) {
        chosen = r;
        break;
      }
    }
    const rect =
      chosen ??
      (typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    const dist = pointRectDist(x, y, rect);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = x > (rect.left + rect.right) / 2 ? idx + 1 : idx;
    }
    return rect;
  };

  // Multi-line text runs aren't monotonic in x, so inspect line direction first.
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = measureAt(mid);
    if (y < rect.top) {
      hi = mid - 1;
    } else if (y > rect.bottom) {
      lo = mid + 1;
    } else if (x < rect.left) {
      hi = mid - 1;
    } else if (x > rect.right) {
      lo = mid + 1;
    } else {
      break;
    }
  }
  const nearLo = Math.max(0, lo - 2);
  const nearHi = Math.min(boundaries.length - 2, lo + 2);
  for (let i = nearLo; i <= nearHi; i++) measureAt(i);

  return { offset: run.start + boundaries[bestIdx], dist: bestDist };
}

export function resolveOffsetByGeometry(
  index: TextIndex,
  x: number,
  y: number,
): { offset: number; exact: boolean } | null {
  if (!index.runs.length) return null;
  const hitEl =
    typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
  const hitBlock = hitEl && index.root.contains(hitEl) ? closestBlockOf(hitEl, index.root) : null;
  const blockCandidates = hitBlock ? index.runs.filter((r) => r.block === hitBlock) : [];
  const range = document.createRange();

  const scan = (runs: TextRun[]) => {
    let bestRun: TextRun | null = null;
    let bestRunDist = Number.POSITIVE_INFINITY;
    let bestLineRect: DOMRect | null = null;

    for (const run of runs) {
      range.selectNodeContents(run.node);
      const rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
      let minD = Number.POSITIVE_INFINITY;
      let minRect: DOMRect | null = null;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width < 0.5 && r.height < 0.5) continue;
        const d = pointRectDist(x, y, r);
        if (d < minD) {
          minD = d;
          minRect = r;
        }
      }
      if (minD === Number.POSITIVE_INFINITY && typeof range.getBoundingClientRect === "function") {
        const r = range.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          minD = pointRectDist(x, y, r);
          minRect = r;
        }
      }
      if (minD < bestRunDist) {
        bestRunDist = minD;
        bestRun = run;
        bestLineRect = minRect;
      }
    }
    return { bestRun, bestRunDist, bestLineRect };
  };

  let picked = blockCandidates.length ? scan(blockCandidates) : scan(index.runs);
  if (blockCandidates.length && (!picked.bestRun || picked.bestRunDist > 24)) {
    const allPicked = scan(index.runs);
    if (allPicked.bestRun && allPicked.bestRunDist < picked.bestRunDist) {
      picked = allPicked;
    }
  }
  if (!picked.bestRun) return null;

  // Clamp y into the nearest rendered line box so line-height gaps never jump to line edges.
  const targetY =
    picked.bestLineRect && picked.bestLineRect.height > 1
      ? Math.max(picked.bestLineRect.top + 0.5, Math.min(picked.bestLineRect.bottom - 0.5, y))
      : y;
  const resolved = resolveOffsetInRun(picked.bestRun, x, targetY);
  return { offset: resolved.offset, exact: resolved.dist <= 24 };
}

export function resolveOffsetAtPoint(
  index: TextIndex,
  x: number,
  y: number,
): { offset: number; exact: boolean } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (
      cx: number,
      cy: number,
    ) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (cx: number, cy: number) => Range | null;
  };
  let node: Node | null = null;
  let nodeOffset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) {
      node = pos.offsetNode;
      nodeOffset = pos.offset;
    }
  }
  if (!node && typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) {
      node = r.startContainer;
      nodeOffset = r.startOffset;
    }
  }
  // Under iOS Safari `-webkit-user-select: none`, caret APIs may return an Element container
  // at offset 0 instead of the Text node; only accept direct Text-node hits near (x, y).
  if (node && node.nodeType === Node.TEXT_NODE && index.root.contains(node)) {
    const offset = domPointToOffset(index, node, nodeOffset);
    if (offset != null) {
      const pt = offsetToDomPoint(index, offset, true);
      if (pt) {
        const range = document.createRange();
        if (typeof range.getBoundingClientRect !== "function") {
          return { offset: snapToGrapheme(index.text, offset), exact: true };
        }
        const len = pt.node.nodeValue?.length ?? 0;
        const a = Math.min(pt.offset, Math.max(0, len - 1));
        const b = Math.min(len, a + 1);
        range.setStart(pt.node, a);
        range.setEnd(pt.node, b);
        const rect = range.getBoundingClientRect();
        if ((rect.width === 0 && rect.height === 0) || pointRectDist(x, y, rect) <= 28) {
          return { offset: snapToGrapheme(index.text, offset), exact: true };
        }
      } else {
        return { offset: snapToGrapheme(index.text, offset), exact: true };
      }
    }
  }
  return resolveOffsetByGeometry(index, x, y);
}

export function createTextAnchor(
  index: TextIndex,
  rawStart: number,
  rawEnd: number,
  blockPath?: string,
): TextAnchor | null {
  let start = Math.max(0, Math.min(index.text.length, Math.min(rawStart, rawEnd)));
  let end = Math.max(0, Math.min(index.text.length, Math.max(rawStart, rawEnd)));
  while (start < end && (index.text[start] === "\n" || index.text[start] === "\t")) start++;
  while (end > start && (index.text[end - 1] === "\n" || index.text[end - 1] === "\t")) end--;
  if (end <= start) return null;
  const exact = index.text.slice(start, end);
  if (!exact.trim()) return null;
  return {
    messageId: index.messageId,
    start,
    end,
    exact,
    prefix: index.text.slice(Math.max(0, start - CONTEXT_LEN), start),
    suffix: index.text.slice(end, Math.min(index.text.length, end + CONTEXT_LEN)),
    ...(blockPath ? { blockPath } : {}),
  };
}

function commonSuffixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

export function restoreTextAnchor(
  index: TextIndex,
  anchor: TextAnchor,
): { start: number; end: number } | null {
  if (!anchor.exact) return null;
  const { text } = index;
  if (
    anchor.start >= 0 &&
    anchor.end <= text.length &&
    text.slice(anchor.start, anchor.end) === anchor.exact
  ) {
    const preOk =
      !anchor.prefix ||
      commonSuffixLen(
        text.slice(Math.max(0, anchor.start - CONTEXT_LEN), anchor.start),
        anchor.prefix,
      ) >= Math.min(4, anchor.prefix.length);
    const sufOk =
      !anchor.suffix ||
      commonPrefixLen(text.slice(anchor.end, anchor.end + CONTEXT_LEN), anchor.suffix) >=
        Math.min(4, anchor.suffix.length);
    if (preOk || sufOk) return { start: anchor.start, end: anchor.end };
  }

  const hits: number[] = [];
  let from = 0;
  while (from <= text.length - anchor.exact.length) {
    const at = text.indexOf(anchor.exact, from);
    if (at < 0) break;
    hits.push(at);
    from = at + 1;
  }
  if (hits.length === 0) return null;
  if (hits.length === 1) return { start: hits[0], end: hits[0] + anchor.exact.length };

  let bestPos = -1;
  let bestScore = -1;
  let tied = false;
  for (const pos of hits) {
    const pre = text.slice(Math.max(0, pos - CONTEXT_LEN), pos);
    const suf = text.slice(pos + anchor.exact.length, pos + anchor.exact.length + CONTEXT_LEN);
    const score = commonSuffixLen(pre, anchor.prefix) + commonPrefixLen(suf, anchor.suffix);
    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  if (bestPos < 0 || tied || bestScore === 0) return null;
  return { start: bestPos, end: bestPos + anchor.exact.length };
}

function fencedCode(code: string, lang: string): string {
  const longest = (code.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

export function extractAnchorMarkdown(
  index: TextIndex,
  start: number,
  end: number,
): { markdown: string; preview: string } {
  const exact = index.text.slice(start, end);
  const trimmed = exact.trim();
  const preview = trimmed.replace(/\s+/g, " ").slice(0, 80);

  const startPt = offsetToDomPoint(index, start, true);
  const endPt = offsetToDomPoint(index, end, false);
  if (!startPt || !endPt) return { markdown: trimmed, preview };

  const startPre = startPt.node.parentElement?.closest("pre");
  const endPre = endPt.node.parentElement?.closest("pre");
  if (startPre && startPre === endPre) {
    const codeEl = startPre.querySelector("code");
    const lang =
      (codeEl ? [...codeEl.classList].find((c) => c.startsWith("language-"))?.slice(9) : "") ?? "";
    const codeStr = exact.replace(/^\n+|\n+$/g, "");
    return {
      markdown: fencedCode(codeStr, lang),
      preview: lang ? `[${lang}] ${preview}` : preview,
    };
  }

  const startCell = startPt.node.parentElement?.closest("td, th");
  const endCell = endPt.node.parentElement?.closest("td, th");
  if (startCell && endCell && startCell.closest("table") === endCell.closest("table")) {
    const table = startCell.closest("table")!;
    const headRow = table.querySelector("thead tr");
    const headers = headRow
      ? [...headRow.children]
          .filter((c) => c.tagName === "TD" || c.tagName === "TH")
          .map((c) => (c.textContent ?? "").trim())
      : [];
    if (startCell === endCell) {
      const row = startCell.closest("tr");
      const cells = row
        ? [...row.children].filter((c) => c.tagName === "TD" || c.tagName === "TH")
        : [];
      const colIdx = cells.indexOf(startCell);
      const colHead = colIdx >= 0 ? headers[colIdx] : "";
      if (colHead && startCell.tagName === "TD") {
        return {
          markdown: `| ${colHead} |\n| --- |\n| ${trimmed.replace(/\|/g, "\\|")} |`,
          preview,
        };
      }
      return { markdown: trimmed, preview };
    }
    const rows = exact
      .split("\n")
      .map((r) => r.split("\t").map((c) => c.trim().replace(/\|/g, "\\|")));
    const colCount = rows[0]?.length ?? 0;
    if (headers.length > 0 && headers.length === colCount) {
      const mdRows = [
        `| ${headers.join(" | ")} |`,
        `| ${headers.map(() => "---").join(" | ")} |`,
        ...rows.map((r) => `| ${r.join(" | ")} |`),
      ];
      return { markdown: mdRows.join("\n"), preview };
    }
    return {
      markdown: rows.map((r) => `| ${r.join(" | ")} |`).join("\n"),
      preview,
    };
  }

  const range = document.createRange();
  range.setStart(startPt.node, startPt.offset);
  range.setEnd(endPt.node, endPt.offset);
  const frag = range.cloneContents();
  const div = document.createElement("div");
  div.appendChild(frag);
  for (const el of div.querySelectorAll(INK_EXCLUDED_SELECTOR)) el.remove();
  const hasFormatting = Boolean(
    div.querySelector(
      "strong, b, em, i, code, pre, a, ul, ol, li, h1, h2, h3, h4, h5, h6, blockquote",
    ),
  );
  if (!hasFormatting) return { markdown: trimmed, preview };
  const md = selectionToMarkdown(div.innerHTML)?.trim();
  return { markdown: md || trimmed, preview };
}

function intersectRect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): { left: number; top: number; right: number; bottom: number } | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right - left < 0.5 || bottom - top < 0.5) return null;
  return { left, top, right, bottom };
}

export function mergeInkStrips(raw: InkStripRect[]): InkStripRect[] {
  if (raw.length <= 1) return raw;
  const sorted = [...raw].sort((a, b) =>
    Math.abs(a.top - b.top) <= SAME_LINE_Y_TOL ? a.left - b.left : a.top - b.top,
  );
  const merged: InkStripRect[] = [];
  for (const strip of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.surface === strip.surface &&
      prev.cell === strip.cell &&
      Math.abs(prev.top - strip.top) <= SAME_LINE_Y_TOL &&
      Math.abs(prev.height - strip.height) <= SAME_LINE_H_TOL &&
      strip.left <= prev.left + prev.width + SAME_LINE_GAP
    ) {
      const right = Math.max(prev.left + prev.width, strip.left + strip.width);
      const top = Math.min(prev.top, strip.top);
      const bottom = Math.max(prev.top + prev.height, strip.top + strip.height);
      prev.left = Math.min(prev.left, strip.left);
      prev.top = top;
      prev.width = right - prev.left;
      prev.height = bottom - top;
    } else {
      merged.push({ ...strip });
    }
  }
  return merged;
}

export function measureAnchorRects(
  layerEl: Element,
  index: TextIndex,
  start: number,
  end: number,
): InkStripRect[] {
  if (end <= start) return [];
  const origin = layerEl.getBoundingClientRect();
  const range = document.createRange();
  const raw: InkStripRect[] = [];

  for (const run of index.runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    const localStart = Math.max(0, start - run.start);
    const localEnd = Math.min(run.end - run.start, end - run.start);
    if (localEnd <= localStart) continue;

    range.setStart(run.node, localStart);
    range.setEnd(run.node, localEnd);
    const clientRects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
    const scrollClipEl = run.node.parentElement?.closest(
      "pre, .table-scroll-wrapper, .mermaid-diagram",
    );
    const clipRect = scrollClipEl ? scrollClipEl.getBoundingClientRect() : null;

    for (let i = 0; i < clientRects.length; i++) {
      const rect = clientRects[i];
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const box = clipRect ? intersectRect(rect, clipRect) : rect;
      if (!box) continue;
      raw.push({
        left: box.left - origin.left,
        top: box.top - origin.top,
        width: box.right - box.left,
        height: box.bottom - box.top,
        surface: run.surface,
        cell: run.cell,
      });
    }
  }

  return mergeInkStrips(raw).map((s) => ({
    ...s,
    left: s.left - STRIP_PAD_X,
    top: s.top - STRIP_PAD_Y,
    width: s.width + STRIP_PAD_X * 2,
    height: s.height + STRIP_PAD_Y * 2,
  }));
}

export function measureElementRects(layerEl: Element, targetEl: Element): InkStripRect[] {
  const origin = layerEl.getBoundingClientRect();
  const rect = targetEl.getBoundingClientRect();
  if (rect.width < 0.5 || rect.height < 0.5) return [];
  const scrollClipEl = targetEl.parentElement?.closest("pre, .table-scroll-wrapper");
  const box = scrollClipEl ? intersectRect(rect, scrollClipEl.getBoundingClientRect()) : rect;
  if (!box) return [];
  return [
    {
      left: box.left - origin.left,
      top: box.top - origin.top,
      width: box.right - box.left,
      height: box.bottom - box.top,
      surface: "prose",
      cell: null,
    },
  ];
}

export function paintInkLayers(
  container: Element | null,
  items: InkOverlayItem[],
  resolveElement?: (msgEl: Element, blockPath: string) => Element | null,
): PaintedHit[] {
  if (!container) return [];
  const byMsg = new Map<string, InkOverlayItem[]>();
  for (const item of items) {
    const list = byMsg.get(item.messageId);
    if (list) list.push(item);
    else byMsg.set(item.messageId, [item]);
  }

  const hits: PaintedHit[] = [];
  const layers = container.querySelectorAll<HTMLElement>(".ink-layer");

  // Read phase: measure every strip before mutating overlay DOM.
  const plan: Array<{
    layer: HTMLElement;
    strips: Array<{
      item: InkOverlayItem;
      rect: InkStripRect;
    }>;
  }> = [];

  for (const layer of layers) {
    const msgEl = layer.closest(".message");
    const msgId = msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : "";
    const msgItems = msgId ? byMsg.get(msgId) : undefined;
    if (!msgEl || !msgItems || msgItems.length === 0) {
      plan.push({ layer, strips: [] });
      continue;
    }

    const index = msgItems.some((it) => it.anchor) ? buildTextIndex(msgEl) : null;
    const origin = layer.getBoundingClientRect();
    const strips: Array<{ item: InkOverlayItem; rect: InkStripRect }> = [];

    for (const item of msgItems) {
      let rects: InkStripRect[] = [];
      if (item.anchor && index) {
        const restored = restoreTextAnchor(index, item.anchor);
        if (restored) {
          rects = measureAnchorRects(layer, index, restored.start, restored.end);
        }
      } else if (item.regionRect) {
        rects = [
          {
            ...item.regionRect,
            surface: "prose",
            cell: null,
          },
        ];
      } else if (item.wholeMessage) {
        const body = msgEl.querySelector(".message-body");
        if (body) rects = measureElementRects(layer, body);
      } else if (item.blockPath && resolveElement) {
        const target = resolveElement(msgEl, item.blockPath);
        if (target) rects = measureElementRects(layer, target);
      }
      if (rects.length > 0) {
        for (const rect of rects) strips.push({ item, rect });
        if (!item.live) {
          hits.push({
            key: item.key,
            messageId: item.messageId,
            rects: rects.map((r) => ({
              left: origin.left + r.left,
              top: origin.top + r.top,
              right: origin.left + r.left + r.width,
              bottom: origin.top + r.top + r.height,
            })),
          });
        }
      }
    }
    plan.push({ layer, strips });
  }

  // Write phase: update dedicated .ink-layer children only.
  for (const { layer, strips } of plan) {
    if (strips.length === 0) {
      if (layer.childNodes.length > 0) layer.textContent = "";
      continue;
    }
    const frag = document.createDocumentFragment();
    for (const { item, rect } of strips) {
      const el = document.createElement("div");
      el.className = "ink-strip";
      el.dataset.intent = item.intent;
      el.dataset.surface = rect.surface;
      if (item.editing) el.dataset.editing = "true";
      if (item.live) el.dataset.live = "true";
      el.style.left = `${rect.left}px`;
      el.style.top = `${rect.top}px`;
      el.style.width = `${rect.width}px`;
      el.style.height = `${rect.height}px`;
      frag.appendChild(el);
    }
    layer.textContent = "";
    layer.appendChild(frag);
  }

  return hits;
}

export function hitTestPaintedInk(hits: PaintedHit[], x: number, y: number): PaintedHit | null {
  for (let i = hits.length - 1; i >= 0; i--) {
    const hit = hits[i];
    for (const r of hit.rects) {
      if (x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3) {
        return hit;
      }
    }
  }
  return null;
}

export function endpointExcerpt(text: string, offset: number, maxChars = 18): string {
  const clean = text.slice(Math.max(0, offset - maxChars), offset).replace(/[\n\t]+/g, " ");
  const prefix = offset > maxChars ? "…" : "";
  return `${prefix}${clean}`;
}
