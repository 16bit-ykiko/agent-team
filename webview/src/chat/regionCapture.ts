import type { AgentInfo, Message } from "../state/useServer";
import { readViewportFacts, type ViewportFacts } from "../viewport/facts";
import { domPathOf, messageAuthorOf, type Intent, type PickItem } from "./multiSelect";

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NormalizedCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionElementDump {
  selector: string;
  tag: string;
  id?: string;
  classes: string[];
  ariaLabel?: string;
  role?: string;
  text?: string;
  rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  styles: {
    display: string;
    position: string;
    zIndex: string;
    overflow: string;
    padding: string;
    margin: string;
    borderRadius: string;
    color: string;
    backgroundColor: string;
    fontSize: string;
    pointerEvents: string;
    opacity: string;
  };
}

export interface RegionDomDump {
  capturedAt: string;
  url: string;
  userAgent: string;
  viewport: ViewportFacts;
  window: { innerWidth: number; innerHeight: number; devicePixelRatio: number };
  surface: string;
  box: ViewportRect;
  crop: NormalizedCrop;
  elements: RegionElementDump[];
  html: string[];
}

export interface RegionMeta {
  surface: string;
  crop: NormalizedCrop;
  hasVisual: boolean;
  previewUrl?: string;
  file?: File;
  viewportRect?: ViewportRect;
  messageRect?: { left: number; top: number; width: number; height: number };
  dump?: RegionDomDump;
}

const MAX_CROP_DIM = 1600;
const MAX_REGION_TEXT = 2400;
const MAX_DUMP_ELEMENTS = 60;
const MAX_DUMP_HTML_ROOTS = 8;
const MAX_DUMP_HTML_CHARS = 16_000;
const EXPAND_HIT_PX = 4;

const REGION_IGNORE_SELECTOR = [
  ".pick-shell",
  ".box-capture-overlay",
  ".ink-layer",
  ".page-box-layer",
  ".katex-mathml",
  "annotation",
  "script",
  "style",
  'input[type="password"]',
  'input[type="hidden"]',
].join(", ");

const SEMANTIC_UNIT_SELECTOR = [
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "blockquote",
  "td",
  "th",
  "button",
  "a",
  "label",
  ".panel-title",
  ".titlebar-command-center",
  ".ws-info-item",
  ".ws-group-header",
  ".task-item",
  ".sidebar-header",
  ".sidebar-footer",
  ".status-footer-trigger",
  ".status-footer-preview",
  ".preview-chip",
  ".task-preview-btn",
  ".status-chip",
  ".message-header",
  ".step-header",
  ".subagent-header",
].join(", ");

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function intersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): ViewportRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right - left <= 0.5 || bottom - top <= 0.5) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function toBounds(r: ViewportRect, pad = 0) {
  return {
    left: r.left - pad,
    top: r.top - pad,
    right: r.left + r.width + pad,
    bottom: r.top + r.height + pad,
  };
}

function normalizeCrop(box: ViewportRect, host: ViewportRect): NormalizedCrop {
  const w = Math.max(1, host.width);
  const h = Math.max(1, host.height);
  return {
    x: round3(clamp01((box.left - host.left) / w)),
    y: round3(clamp01((box.top - host.top) / h)),
    width: round3(clamp01(box.width / w)),
    height: round3(clamp01(box.height / h)),
  };
}

function formatCropPct(crop: NormalizedCrop): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return `x=${pct(crop.x)}, y=${pct(crop.y)}, w=${pct(crop.width)}, h=${pct(crop.height)}`;
}

function basenameOf(path: string): string {
  const clean = path.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "";
}

function truncate(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function renderedMediaContentRect(
  el: HTMLImageElement | HTMLVideoElement,
  naturalWidth: number,
  naturalHeight: number,
): ViewportRect {
  const box = el.getBoundingClientRect();
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  const padL = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
  const padR = cs ? parseFloat(cs.paddingRight) || 0 : 0;
  const padT = cs ? parseFloat(cs.paddingTop) || 0 : 0;
  const padB = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
  const borL = cs ? parseFloat(cs.borderLeftWidth) || 0 : 0;
  const borR = cs ? parseFloat(cs.borderRightWidth) || 0 : 0;
  const borT = cs ? parseFloat(cs.borderTopWidth) || 0 : 0;
  const borB = cs ? parseFloat(cs.borderBottomWidth) || 0 : 0;

  const innerLeft = box.left + borL + padL;
  const innerTop = box.top + borT + padT;
  const innerW = Math.max(1, box.width - borL - borR - padL - padR);
  const innerH = Math.max(1, box.height - borT - borB - padT - padB);
  const fit = cs?.objectFit || "fill";

  if (!naturalWidth || !naturalHeight || fit === "fill") {
    return { left: innerLeft, top: innerTop, width: innerW, height: innerH };
  }

  const natRatio = naturalWidth / naturalHeight;
  const boxRatio = innerW / innerH;
  if (fit === "contain" || fit === "scale-down") {
    let drawW = innerW;
    let drawH = innerH;
    if (natRatio > boxRatio) {
      drawH = innerW / natRatio;
    } else {
      drawW = innerH * natRatio;
    }
    if (fit === "scale-down") {
      drawW = Math.min(drawW, naturalWidth);
      drawH = Math.min(drawH, naturalHeight);
    }
    return {
      left: innerLeft + (innerW - drawW) / 2,
      top: innerTop + (innerH - drawH) / 2,
      width: drawW,
      height: drawH,
    };
  }
  return { left: innerLeft, top: innerTop, width: innerW, height: innerH };
}

function isOriginCleanUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  try {
    const resolved = new URL(url, window.location.href);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

async function canvasToCropFile(
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  crop: NormalizedCrop,
  fileName: string,
): Promise<{ file: File; previewUrl: string } | null> {
  if (naturalW <= 0 || naturalH <= 0) return null;
  const sx = Math.round(crop.x * naturalW);
  const sy = Math.round(crop.y * naturalH);
  const sw = Math.max(1, Math.round(crop.width * naturalW));
  const sh = Math.max(1, Math.round(crop.height * naturalH));

  let dw = sw;
  let dh = sh;
  if (dw > MAX_CROP_DIM || dh > MAX_CROP_DIM) {
    const scale = MAX_CROP_DIM / Math.max(dw, dh);
    dw = Math.max(1, Math.round(dw * scale));
    dh = Math.max(1, Math.round(dh * scale));
  }

  try {
    const canvas = document.createElement("canvas");
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) return null;
    const file = new File([blob], fileName, { type: "image/png" });
    const previewUrl = URL.createObjectURL(file);
    return { file, previewUrl };
  } catch {
    return null;
  }
}

function messageRectFor(msgEl: Element | null, box: ViewportRect) {
  if (!msgEl) return undefined;
  const layer = msgEl.querySelector(".ink-layer") ?? msgEl;
  const origin = layer.getBoundingClientRect();
  if (origin.width <= 0 && origin.height <= 0) return undefined;
  return {
    left: box.left - origin.left,
    top: box.top - origin.top,
    width: box.width,
    height: box.height,
  };
}

function surfaceLabelOf(el: Element | null): string {
  if (!el) return "页面区域";
  if (el.closest(".input-area, .input-row, .voice-bar")) return "输入栏";
  if (el.closest(".board-page")) return "看板";
  if (el.closest(".files-panel.changes, .changes")) return "变更 Diff";
  if (el.closest(".files-panel")) return "文件面板";
  if (el.closest(".workbench-editor")) return "代码面板";
  if (el.closest(".side-panel")) return "侧边面板";
  if (el.closest(".sidebar")) return "会话栏";
  if (el.closest(".titlebar")) return "全局顶栏";
  if (el.closest(".panel-header, .empty-header")) return "工作区顶栏";
  if (el.closest(".agent-popover")) return "Agent 面板";
  if (el.closest(".status-popover")) return "系统状态";
  if (el.closest(".step-group, .subagent-item")) return "工具步骤";
  if (el.closest(".message")) return "对话消息";
  return "页面区域";
}

function isHiddenElement(el: Element): boolean {
  if (el.closest(REGION_IGNORE_SELECTOR)) return true;
  if (el instanceof HTMLElement && el.hidden) return true;
  if (typeof getComputedStyle === "function") {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return true;
  }
  return false;
}

function visibleRectOf(el: Element): ViewportRect | null {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return null;
  let curRect: ViewportRect = { left: r.left, top: r.top, width: r.width, height: r.height };
  if (typeof getComputedStyle !== "function") return curRect;
  let parent = el.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const cs = getComputedStyle(parent);
    const clipsY =
      cs.overflowY === "auto" ||
      cs.overflowY === "scroll" ||
      cs.overflowY === "hidden" ||
      cs.overflowY === "clip";
    const clipsX =
      cs.overflowX === "auto" ||
      cs.overflowX === "scroll" ||
      cs.overflowX === "hidden" ||
      cs.overflowX === "clip";
    if (clipsX || clipsY) {
      const pr = parent.getBoundingClientRect();
      if (pr.width > 0 || pr.height > 0) {
        const next = intersect(toBounds(curRect), {
          left: clipsX ? pr.left : Number.NEGATIVE_INFINITY,
          right: clipsX ? pr.right : Number.POSITIVE_INFINITY,
          top: clipsY ? pr.top : Number.NEGATIVE_INFINITY,
          bottom: clipsY ? pr.bottom : Number.POSITIVE_INFINITY,
        });
        if (!next) return null;
        curRect = next;
      }
    }
    parent = parent.parentElement;
  }
  return curRect;
}

function svgBoxCoords(svg: SVGSVGElement, hit: ViewportRect): string | null {
  try {
    const ctm = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
    if (ctm && typeof ctm.inverse === "function") {
      const inv = ctm.inverse();
      const mapPt = (x: number, y: number) => ({
        x: Math.round(inv.a * x + inv.c * y + inv.e),
        y: Math.round(inv.b * x + inv.d * y + inv.f),
      });
      const tl = mapPt(hit.left, hit.top);
      const br = mapPt(hit.left + hit.width, hit.top + hit.height);
      return `SVG(${Math.min(tl.x, br.x)}, ${Math.min(tl.y, br.y)}, ${Math.abs(br.x - tl.x)}×${Math.abs(br.y - tl.y)})`;
    }
  } catch {}
  return null;
}

function collectIntersectingContent(
  root: Element,
  box: ViewportRect,
): {
  lines: string[];
  controls: string[];
  surfaces: string[];
  touchedMessages: Set<Element>;
  primaryEl: Element | null;
} {
  // Expand hit bounds slightly so grazing an edge includes the full element rather than missing it.
  const boxBounds = toBounds(box, EXPAND_HIT_PX);
  const lines: string[] = [];
  const seenLines = new Set<string>();
  const controls: string[] = [];
  const seenControls = new Set<string>();
  const surfaces: string[] = [];
  const seenSurfaces = new Set<string>();
  const touchedMessages = new Set<Element>();
  let primaryEl: Element | null = null;
  let primaryArea = 0;
  let totalChars = 0;

  const addSurface = (el: Element | null) => {
    if (!el) return;
    const label = surfaceLabelOf(el);
    if (!seenSurfaces.has(label)) {
      seenSurfaces.add(label);
      surfaces.push(label);
    }
    const msg = el.closest(".message");
    if (msg) touchedMessages.add(msg);
  };

  const recordPrimary = (el: Element, hit: ViewportRect) => {
    addSurface(el);
    const area = hit.width * hit.height;
    if (area > primaryArea) {
      primaryArea = area;
      primaryEl = el;
    }
  };

  const pushLine = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean || seenLines.has(clean) || totalChars >= MAX_REGION_TEXT) return;
    seenLines.add(clean);
    lines.push(clean);
    totalChars += clean.length;
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node = walker.nextNode();

  while (node && totalChars < MAX_REGION_TEXT) {
    const textNode = node as Text;
    const raw = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (raw.trim() && parent && !isHiddenElement(parent) && !parent.closest(".mermaid-block")) {
      const parentVisible = visibleRectOf(parent);
      if (parentVisible) {
        let hit: ViewportRect | null = null;
        if (typeof range.getClientRects === "function") {
          range.selectNodeContents(textNode);
          const rects = range.getClientRects();
          const visBounds = toBounds(parentVisible);
          for (let i = 0; i < rects.length; i++) {
            const clipped = intersect(visBounds, rects[i]);
            const h = clipped ? intersect(boxBounds, toBounds(clipped)) : null;
            if (h) {
              hit = h;
              break;
            }
          }
        }
        if (!hit) {
          hit = intersect(boxBounds, toBounds(parentVisible));
        }
        if (hit) {
          recordPrimary(parent, hit);
          // Expand to the touched semantic unit's full text instead of clipping mid-phrase.
          const unit = parent.closest(SEMANTIC_UNIT_SELECTOR);
          const unitText =
            unit && !isHiddenElement(unit) && (unit.textContent ?? "").length <= 320
              ? (unit.textContent ?? "")
              : raw;
          pushLine(unitText);
        }
      }
    }
    node = walker.nextNode();
  }

  // Capture touched semantic rows/blocks directly (e.g. sidebar items, header titles, status chips).
  for (const unit of root.querySelectorAll(
    ".task-item, .ws-group-header, .sidebar-header, .panel-title, .ws-info-item, .status-chip, .step-header, .subagent-header",
  )) {
    if (isHiddenElement(unit)) continue;
    const vis = visibleRectOf(unit);
    if (!vis) continue;
    const hit = intersect(boxBounds, toBounds(vis));
    if (!hit) continue;
    recordPrimary(unit, hit);
    pushLine(unit.textContent ?? "");
  }

  // Capture all interactive controls (header, sidebar, composer buttons/inputs, links) touched by the box.
  for (const el of root.querySelectorAll(
    "button, a, textarea, input, select, [role='button'], [aria-label]",
  )) {
    if (isHiddenElement(el)) continue;
    const vis = visibleRectOf(el);
    if (!vis) continue;
    const hit = intersect(boxBounds, toBounds(vis));
    if (!hit) continue;
    recordPrimary(el, hit);
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const placeholder = el.placeholder?.trim();
      const val = el.value?.trim();
      const desc = val
        ? `输入框（内容：${truncate(val, 40)}）`
        : placeholder
          ? `输入框（${placeholder}）`
          : "输入框";
      if (!seenControls.has(desc)) {
        seenControls.add(desc);
        controls.push(desc);
      }
      continue;
    }
    const label = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    if (label && !seenControls.has(label) && !seenLines.has(label)) {
      seenControls.add(label);
      controls.push(label);
    }
  }

  // Check major containers directly so even empty padding areas of header/sidebar/composer resolve.
  for (const container of root.querySelectorAll(
    ".titlebar, .panel-header, .sidebar, .sidebar-footer, .input-row, .input-area, .board-page, .side-panel, .workbench-editor, .agent-popover, .status-popover",
  )) {
    if (isHiddenElement(container)) continue;
    const r = container.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    const hit = intersect(boxBounds, r);
    if (hit) recordPrimary(container, hit);
  }

  return { lines, controls, surfaces, touchedMessages, primaryEl };
}

async function captureImageAddon(
  img: HTMLImageElement,
  box: ViewportRect,
): Promise<{
  crop: NormalizedCrop;
  asset: string;
  label: string;
  hasVisual: boolean;
  file?: File;
  previewUrl?: string;
  msgEl: Element | null;
  blockPath: string | null;
} | null> {
  const naturalW = img.naturalWidth || img.width || 0;
  const naturalH = img.naturalHeight || img.height || 0;
  const contentRect = renderedMediaContentRect(img, naturalW, naturalH);
  const hit = intersect(toBounds(box), toBounds(contentRect));
  if (!hit) return null;

  const crop = normalizeCrop(hit, contentRect);
  const wrap = img.closest(".media-image-wrap");
  const asset = wrap?.getAttribute("data-media-path") || img.getAttribute("src") || "";
  const label = img.getAttribute("alt")?.trim() || basenameOf(asset) || "image";
  const msgEl = img.closest(".message");
  const blockPath = msgEl && wrap ? domPathOf(msgEl, wrap) : null;

  const canPixelCrop =
    img.complete && naturalW > 0 && naturalH > 0 && isOriginCleanUrl(img.currentSrc || img.src);
  const visual = canPixelCrop
    ? await canvasToCropFile(
        img,
        naturalW,
        naturalH,
        crop,
        `crop-${basenameOf(label) || "region"}.png`,
      )
    : null;

  return {
    crop,
    asset,
    label,
    hasVisual: Boolean(visual),
    file: visual?.file,
    previewUrl: visual?.previewUrl,
    msgEl,
    blockPath,
  };
}

async function captureVideoAddon(video: HTMLVideoElement, box: ViewportRect) {
  const naturalW = video.videoWidth || 0;
  const naturalH = video.videoHeight || 0;
  const contentRect = renderedMediaContentRect(video, naturalW, naturalH);
  const hit = intersect(toBounds(box), toBounds(contentRect));
  if (!hit) return null;

  const crop = normalizeCrop(hit, contentRect);
  const wrap = video.closest(".file-video");
  const asset = wrap?.getAttribute("data-media-path") || video.getAttribute("src") || "";
  const label = video.getAttribute("aria-label")?.trim() || basenameOf(asset) || "video";
  const atSec = Number.isFinite(video.currentTime) ? video.currentTime.toFixed(2) : "0.00";
  const msgEl = video.closest(".message");
  const blockPath = msgEl && wrap ? domPathOf(msgEl, wrap) : null;
  const canCrop = naturalW > 0 && naturalH > 0 && isOriginCleanUrl(video.currentSrc || video.src);
  const visual = canCrop
    ? await canvasToCropFile(video, naturalW, naturalH, crop, `video-frame-${atSec}s.png`)
    : null;

  return {
    crop,
    asset,
    label,
    atSec,
    hasVisual: Boolean(visual),
    file: visual?.file,
    previewUrl: visual?.previewUrl,
    msgEl,
    blockPath,
  };
}

function captureMermaidAddon(mermaidEl: Element, box: ViewportRect) {
  const diagramEl = mermaidEl.querySelector(".mermaid-diagram") ?? mermaidEl;
  const hostRect = diagramEl.getBoundingClientRect();
  const hit = intersect(toBounds(box), hostRect);
  if (!hit) return null;

  const crop = normalizeCrop(hit, hostRect);
  const src = (
    mermaidEl.getAttribute("data-mermaid-source") ??
    mermaidEl.querySelector("code")?.textContent ??
    ""
  ).trim();
  const svg = mermaidEl.querySelector("svg");
  const svgCoords = svg ? svgBoxCoords(svg, hit) : null;

  const labels: string[] = [];
  if (svg) {
    const seen = new Set<string>();
    for (const node of svg.querySelectorAll("text, .nodeLabel, .edgeLabel, .cluster-label")) {
      const r = node.getBoundingClientRect();
      if (!intersect(toBounds(hit, EXPAND_HIT_PX), r)) continue;
      const t = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        labels.push(t);
      }
    }
  }

  return {
    crop,
    src,
    svgCoords,
    labels,
    msgEl: mermaidEl.closest(".message"),
    blockPath: mermaidEl.closest(".message")
      ? domPathOf(mermaidEl.closest(".message")!, mermaidEl)
      : null,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function selectorPathOf(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== document.body && parts.length < 4) {
    let seg = cur.tagName.toLowerCase();
    if (cur.id) {
      seg += `#${cur.id}`;
      parts.unshift(seg);
      break;
    }
    const cls = [...cur.classList].filter((c) => !c.startsWith("hljs-")).slice(0, 2);
    if (cls.length) seg += `.${cls.join(".")}`;
    parts.unshift(seg);
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

function sanitizeSubtreeHtml(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  for (const bad of clone.querySelectorAll(REGION_IGNORE_SELECTOR)) bad.remove();
  for (const frame of clone.querySelectorAll("iframe")) {
    frame.removeAttribute("src");
    frame.removeAttribute("srcdoc");
  }
  for (const link of clone.querySelectorAll('a[href*="html-preview/"]')) {
    link.removeAttribute("href");
  }
  const raw = clone.outerHTML;
  return raw.length > MAX_DUMP_HTML_CHARS
    ? `${raw.slice(0, MAX_DUMP_HTML_CHARS)}…<!-- truncated -->`
    : raw;
}

function buildRegionDomDump(
  appRoot: Element,
  box: ViewportRect,
  crop: NormalizedCrop,
  surface: string,
): RegionDomDump {
  const boxBounds = toBounds(box, EXPAND_HIT_PX);
  const candidates: Element[] = [];
  const all = appRoot.querySelectorAll("*");
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if (isHiddenElement(el)) continue;
    const vis = visibleRectOf(el);
    if (!vis) continue;
    if (!intersect(boxBounds, toBounds(vis))) continue;
    candidates.push(el);
  }

  // Keep concise leaf/semantic elements for geometry+styles, capped to avoid bloated dumps.
  const interesting = candidates.filter((el) => {
    const tag = el.tagName;
    if (
      tag === "BUTTON" ||
      tag === "A" ||
      tag === "TEXTAREA" ||
      tag === "INPUT" ||
      tag === "SELECT" ||
      tag === "IMG" ||
      tag === "VIDEO" ||
      tag === "SVG" ||
      tag === "PRE" ||
      tag === "CODE" ||
      tag === "TABLE" ||
      tag === "P" ||
      tag === "LI" ||
      /^H[1-6]$/.test(tag)
    ) {
      return true;
    }
    return el.matches(
      ".panel-header, .panel-title, .agents-chip, .sidebar, .task-item, .ws-group-header, .input-area, .input-row, .message, .step-group, .subagent-item, .side-panel, .workbench-editor, .board-page, .mermaid-block, .status-chip",
    );
  });
  const pickedEls = (interesting.length > 0 ? interesting : candidates).slice(0, MAX_DUMP_ELEMENTS);

  const elements: RegionElementDump[] = pickedEls.map((el) => {
    const r = el.getBoundingClientRect();
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    const ariaLabel = el.getAttribute("aria-label")?.trim() || undefined;
    const role = el.getAttribute("role")?.trim() || undefined;
    const rawText =
      el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
        ? el.value || el.placeholder || ""
        : (el.textContent ?? "");
    const text = truncate(rawText, 120) || undefined;
    return {
      selector: selectorPathOf(el),
      tag: el.tagName.toLowerCase(),
      ...(el.id ? { id: el.id } : {}),
      classes: [...el.classList],
      ...(ariaLabel ? { ariaLabel } : {}),
      ...(role ? { role } : {}),
      ...(text ? { text } : {}),
      rect: {
        left: round1(r.left),
        top: round1(r.top),
        right: round1(r.right),
        bottom: round1(r.bottom),
        width: round1(r.width),
        height: round1(r.height),
      },
      styles: {
        display: cs?.display ?? "",
        position: cs?.position ?? "",
        zIndex: cs?.zIndex ?? "",
        overflow: cs?.overflow ?? "",
        padding: cs?.padding ?? "",
        margin: cs?.margin ?? "",
        borderRadius: cs?.borderRadius ?? "",
        color: cs?.color ?? "",
        backgroundColor: cs?.backgroundColor ?? "",
        fontSize: cs?.fontSize ?? "",
        pointerEvents: cs?.pointerEvents ?? "",
        opacity: cs?.opacity ?? "",
      },
    };
  });

  // Choose disjoint top-most semantic roots so outerHTML captures full context without duplication.
  const htmlRoots: Element[] = [];
  for (const el of pickedEls) {
    if (el === appRoot || el.matches(".main-panel, .messages")) continue;
    if (htmlRoots.some((root) => root.contains(el))) continue;
    for (let i = htmlRoots.length - 1; i >= 0; i--) {
      if (el.contains(htmlRoots[i])) htmlRoots.splice(i, 1);
    }
    htmlRoots.push(el);
    if (htmlRoots.length >= MAX_DUMP_HTML_ROOTS) break;
  }

  return {
    capturedAt: new Date().toISOString(),
    url: typeof window !== "undefined" ? window.location.href : "",
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    viewport: readViewportFacts(),
    window: {
      innerWidth: typeof window !== "undefined" ? window.innerWidth : 0,
      innerHeight: typeof window !== "undefined" ? window.innerHeight : 0,
      devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
    },
    surface,
    box: {
      left: round1(box.left),
      top: round1(box.top),
      width: round1(box.width),
      height: round1(box.height),
    },
    crop,
    elements,
    html: htmlRoots.map(sanitizeSubtreeHtml),
  };
}

export async function uploadRegionSnapshot(picks: PickItem[]): Promise<string | null> {
  const dumps = picks
    .map((pick, idx) =>
      pick.region?.dump
        ? {
            index: idx + 1,
            intent: pick.intent,
            preview: pick.preview,
            ...pick.region.dump,
          }
        : null,
    )
    .filter((d): d is NonNullable<typeof d> => d !== null);
  if (dumps.length === 0) return null;
  try {
    const res = await fetch("debug/snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        kind: "region_capture",
        takenAt: new Date().toISOString(),
        regions: dumps,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { path?: unknown };
    return typeof data.path === "string" && data.path ? data.path : null;
  } catch {
    return null;
  }
}

export async function capturePageRegion(
  box: ViewportRect,
  appRoot: Element,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
): Promise<PickItem | null> {
  if (box.width < 8 || box.height < 8) return null;
  const boxBounds = toBounds(box, EXPAND_HIT_PX);

  // Always collect ALL intersecting text, controls, and surfaces (never discard surrounding content).
  const collected = collectIntersectingContent(appRoot, box);

  // Also check intersecting images, videos, and Mermaid diagrams.
  let bestImg: { el: HTMLImageElement; score: number } | null = null;
  for (const img of appRoot.querySelectorAll<HTMLImageElement>("img")) {
    if (isHiddenElement(img)) continue;
    if (img.closest(".agent-avatar, .avatar-user, .system-avatar")) continue;
    const r = img.getBoundingClientRect();
    const hit = intersect(boxBounds, r);
    if (!hit) continue;
    const area = hit.width * hit.height;
    if (!bestImg || area > bestImg.score) bestImg = { el: img, score: area };
  }
  const imgAddon = bestImg ? await captureImageAddon(bestImg.el, box) : null;

  let vidAddon: Awaited<ReturnType<typeof captureVideoAddon>> = null;
  if (!imgAddon) {
    for (const video of appRoot.querySelectorAll<HTMLVideoElement>("video")) {
      if (isHiddenElement(video)) continue;
      const r = video.getBoundingClientRect();
      if (intersect(boxBounds, r)) {
        vidAddon = await captureVideoAddon(video, box);
        if (vidAddon) break;
      }
    }
  }

  let mermaidAddon: ReturnType<typeof captureMermaidAddon> = null;
  for (const mermaid of appRoot.querySelectorAll(".mermaid-block")) {
    if (isHiddenElement(mermaid)) continue;
    const r = mermaid.getBoundingClientRect();
    if (intersect(boxBounds, r)) {
      mermaidAddon = captureMermaidAddon(mermaid, box);
      if (mermaidAddon) break;
    }
  }

  let fallbackEl = collected.primaryEl;
  if (!fallbackEl && typeof document.elementFromPoint === "function") {
    fallbackEl = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  }
  if (
    !imgAddon &&
    !vidAddon &&
    !mermaidAddon &&
    !collected.lines.length &&
    !collected.controls.length &&
    !fallbackEl
  ) {
    return null;
  }

  const appRect = appRoot.getBoundingClientRect();
  const pageCrop = normalizeCrop(
    box,
    appRect.width > 0 && appRect.height > 0
      ? appRect
      : { left: 0, top: 0, width: window.innerWidth || 390, height: window.innerHeight || 844 },
  );

  // Only anchor visual wash to a single message when the entire selection lives inside that one message.
  const onlyMessage =
    collected.touchedMessages.size === 1 &&
    collected.surfaces.every((s) => s === "对话消息" || s === "工具步骤")
      ? [...collected.touchedMessages][0]
      : imgAddon?.msgEl && collected.surfaces.length === 0
        ? imgAddon.msgEl
        : vidAddon?.msgEl && collected.surfaces.length === 0
          ? vidAddon.msgEl
          : mermaidAddon?.msgEl && collected.surfaces.length === 0
            ? mermaidAddon.msgEl
            : null;
  const msgId = onlyMessage?.id.startsWith("msg-") ? onlyMessage.id.slice(4) : null;
  const msg = msgId ? messages.find((m) => m.id === msgId) : undefined;

  const surfaceList = [...collected.surfaces];
  if (imgAddon && !surfaceList.includes("图片选区")) surfaceList.unshift("图片选区");
  if (vidAddon && !surfaceList.includes("视频帧选区")) surfaceList.unshift("视频帧选区");
  if (mermaidAddon && !surfaceList.includes("Mermaid 图表")) surfaceList.unshift("Mermaid 图表");
  const surface = surfaceList.length > 0 ? surfaceList.join(" · ") : surfaceLabelOf(fallbackEl);
  const author = msg ? messageAuthorOf(msg, agents) : surface;

  const parts: string[] = [];
  if (imgAddon) {
    parts.push(
      `![${imgAddon.label}](${imgAddon.asset})\n选定图片区域（${formatCropPct(imgAddon.crop)}${imgAddon.hasVisual ? "，已附裁剪截图" : ""}）`,
    );
  }
  if (vidAddon) {
    parts.push(
      `[Video: ${vidAddon.label}](${vidAddon.asset})\n选定视频帧（${vidAddon.atSec}s，${formatCropPct(vidAddon.crop)}${vidAddon.hasVisual ? "，已附裁剪截图" : ""}）`,
    );
  }
  if (mermaidAddon) {
    parts.push(
      [
        `Mermaid 图表选区（${formatCropPct(mermaidAddon.crop)}${mermaidAddon.svgCoords ? ` · ${mermaidAddon.svgCoords}` : ""}）`,
        mermaidAddon.labels.length > 0 ? `框内节点：${mermaidAddon.labels.join("、")}` : "",
        mermaidAddon.src ? `\`\`\`mermaid\n${mermaidAddon.src}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (collected.lines.length > 0 || collected.controls.length > 0 || parts.length === 0) {
    if (parts.length === 0) parts.push(`[${surface} · ${formatCropPct(pageCrop)}]`);
    else parts.push(`[关联页面区域：${surface}]`);
    if (collected.lines.length > 0) parts.push(collected.lines.join("\n"));
    if (collected.controls.length > 0) {
      parts.push(`控件：${collected.controls.slice(0, 12).join("、")}`);
    }
  }

  const previewText = imgAddon
    ? `🖼 ${imgAddon.label} 选区`
    : vidAddon
      ? `🎬 ${vidAddon.label} (${vidAddon.atSec}s)`
      : mermaidAddon
        ? mermaidAddon.labels.length > 0
          ? `Mermaid: ${mermaidAddon.labels.join(" · ")}`
          : "Mermaid 图表选区"
        : (collected.lines[0] ??
          (collected.controls.length > 0
            ? `${surface}: ${collected.controls[0]}`
            : `${surface} 选区`));

  const visualAddon = imgAddon?.hasVisual ? imgAddon : vidAddon?.hasVisual ? vidAddon : null;
  const primaryCrop = imgAddon?.crop ?? vidAddon?.crop ?? mermaidAddon?.crop ?? pageCrop;
  const messageRect = onlyMessage ? messageRectFor(onlyMessage, box) : undefined;
  const dump = buildRegionDomDump(appRoot, box, primaryCrop, surface);

  return {
    key: `region:${msgId ?? "page"}:${Date.now()}:${Math.round(box.left)}:${Math.round(box.top)}`,
    messageId: msgId ?? "__page__",
    blockPath: imgAddon?.blockPath ?? vidAddon?.blockPath ?? mermaidAddon?.blockPath ?? null,
    kind: "region",
    intent,
    author,
    markdown: parts.join("\n\n"),
    preview: truncate(previewText),
    region: {
      surface,
      crop: primaryCrop,
      hasVisual: Boolean(visualAddon),
      file: visualAddon?.file,
      previewUrl: visualAddon?.previewUrl,
      viewportRect: messageRect ? undefined : box,
      messageRect,
      dump,
    },
  };
}
