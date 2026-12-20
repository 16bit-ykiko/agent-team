import type { AgentInfo, Message } from "../state/useServer";
import { domPathOf, messageAuthorOf, type Intent, type PickItem } from "./multiSelect";
import { INK_EXCLUDED_SELECTOR } from "./textInk";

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

export interface RegionMeta {
  surface: string;
  crop: NormalizedCrop;
  hasVisual: boolean;
  previewUrl?: string;
  file?: File;
  messageRect?: { left: number; top: number; width: number; height: number };
}

const MAX_CROP_DIM = 1600;
const MAX_REGION_TEXT = 1800;

const REGION_IGNORE_SELECTOR = [
  ".pick-shell",
  ".box-capture-overlay",
  ".ink-layer",
  ".input-area",
  ".katex-mathml",
  "annotation",
  "script",
  "style",
  "textarea",
  'input[type="password"]',
  'input[type="hidden"]',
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
  if (right - left <= 1 || bottom - top <= 1) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function toBounds(r: ViewportRect) {
  return { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height };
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
  if (el.closest(".board-page")) return "看板";
  if (el.closest(".files-panel.changes, .changes")) return "变更 Diff";
  if (el.closest(".files-panel")) return "文件面板";
  if (el.closest(".side-panel")) return "侧边面板";
  if (el.closest(".sidebar")) return "侧边栏";
  if (el.closest(".panel-header")) return "工作区顶栏";
  if (el.closest(".agent-popover")) return "Agent 面板";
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

async function captureImageCrop(
  img: HTMLImageElement,
  box: ViewportRect,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
): Promise<PickItem | null> {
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
  const msgId = msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : null;
  const msg = msgId ? messages.find((m) => m.id === msgId) : undefined;
  const author = msg ? messageAuthorOf(msg, agents) : surfaceLabelOf(img);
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

  const markdown = [
    `![${label}](${asset})`,
    `选定图片区域（${formatCropPct(crop)}${visual ? "，已附裁剪截图" : ""}）`,
  ].join("\n");

  return {
    key: `region:img:${msgId ?? "page"}:${Date.now()}:${Math.round(crop.x * 1000)}:${Math.round(crop.y * 1000)}`,
    messageId: msgId ?? "__page__",
    blockPath,
    kind: "region",
    intent,
    author,
    markdown,
    preview: truncate(`🖼 ${label} 选区`),
    region: {
      surface: "图片选区",
      crop,
      hasVisual: Boolean(visual),
      file: visual?.file,
      previewUrl: visual?.previewUrl,
      messageRect: messageRectFor(msgEl, hit),
    },
  };
}

async function captureVideoCrop(
  video: HTMLVideoElement,
  box: ViewportRect,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
): Promise<PickItem | null> {
  const naturalW = video.videoWidth || 0;
  const naturalH = video.videoHeight || 0;
  const contentRect = renderedMediaContentRect(video, naturalW, naturalH);
  const hit = intersect(toBounds(box), toBounds(contentRect));
  if (!hit) return null;

  const crop = normalizeCrop(hit, contentRect);
  const wrap = video.closest(".file-video");
  const asset = wrap?.getAttribute("data-media-path") || video.getAttribute("src") || "";
  const label = video.getAttribute("aria-label")?.trim() || basenameOf(asset) || "video";
  const msgEl = video.closest(".message");
  const msgId = msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : null;
  const msg = msgId ? messages.find((m) => m.id === msgId) : undefined;
  const author = msg ? messageAuthorOf(msg, agents) : surfaceLabelOf(video);
  const blockPath = msgEl && wrap ? domPathOf(msgEl, wrap) : null;
  const atSec = Number.isFinite(video.currentTime) ? video.currentTime.toFixed(2) : "0.00";

  const canCrop = naturalW > 0 && naturalH > 0 && isOriginCleanUrl(video.currentSrc || video.src);
  const visual = canCrop
    ? await canvasToCropFile(video, naturalW, naturalH, crop, `video-frame-${atSec}s.png`)
    : null;

  const markdown = [
    `[Video: ${label}](${asset})`,
    `选定视频帧（${atSec}s，${formatCropPct(crop)}${visual ? "，已附裁剪截图" : ""}）`,
  ].join("\n");

  return {
    key: `region:vid:${msgId ?? "page"}:${Date.now()}:${Math.round(crop.x * 1000)}`,
    messageId: msgId ?? "__page__",
    blockPath,
    kind: "region",
    intent,
    author,
    markdown,
    preview: truncate(`🎬 ${label} (${atSec}s)`),
    region: {
      surface: "视频帧选区",
      crop,
      hasVisual: Boolean(visual),
      file: visual?.file,
      previewUrl: visual?.previewUrl,
      messageRect: messageRectFor(msgEl, hit),
    },
  };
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

function captureMermaidRegion(
  mermaidEl: Element,
  box: ViewportRect,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
): PickItem | null {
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
      if (!intersect(toBounds(hit), r)) continue;
      const t = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        labels.push(t);
      }
    }
  }

  const msgEl = mermaidEl.closest(".message");
  const msgId = msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : null;
  const msg = msgId ? messages.find((m) => m.id === msgId) : undefined;
  const author = msg ? messageAuthorOf(msg, agents) : surfaceLabelOf(mermaidEl);
  const blockPath = msgEl ? domPathOf(msgEl, mermaidEl) : null;

  const details = [
    `Mermaid 图表选区（${formatCropPct(crop)}${svgCoords ? ` · ${svgCoords}` : ""}）`,
    labels.length > 0 ? `框内节点：${labels.join("、")}` : "",
    src ? `\`\`\`mermaid\n${src}\n\`\`\`` : "",
  ].filter(Boolean);

  return {
    key: `region:mermaid:${msgId ?? "page"}:${Date.now()}:${Math.round(crop.x * 1000)}`,
    messageId: msgId ?? "__page__",
    blockPath,
    kind: "region",
    intent,
    author,
    markdown: details.join("\n"),
    preview: truncate(labels.length > 0 ? `Mermaid: ${labels.join(" · ")}` : "Mermaid 图表选区"),
    region: {
      surface: "Mermaid 图表",
      crop,
      hasVisual: false,
      messageRect: messageRectFor(msgEl, hit),
    },
  };
}

function collectIntersectingTextAndControls(
  root: Element,
  box: ViewportRect,
): { lines: string[]; controls: string[]; primaryEl: Element | null } {
  const boxBounds = toBounds(box);
  const lines: string[] = [];
  const seenLines = new Set<string>();
  const controls: string[] = [];
  const seenControls = new Set<string>();
  let primaryEl: Element | null = null;
  let primaryArea = 0;

  const recordPrimary = (el: Element, hit: ViewportRect) => {
    const area = hit.width * hit.height;
    if (area > primaryArea) {
      primaryArea = area;
      primaryEl = el;
    }
  };

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node = walker.nextNode();
  let totalChars = 0;

  while (node && totalChars < MAX_REGION_TEXT) {
    const textNode = node as Text;
    const raw = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (raw.trim() && parent && !isHiddenElement(parent)) {
      let matched = false;
      if (typeof range.getClientRects === "function") {
        range.selectNodeContents(textNode);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const hit = intersect(boxBounds, rects[i]);
          if (hit) {
            matched = true;
            recordPrimary(parent, hit);
            break;
          }
        }
      }
      if (!matched) {
        const pr = parent.getBoundingClientRect();
        const hit = intersect(boxBounds, pr);
        if (hit && (pr.width > 0 || pr.height > 0)) {
          matched = true;
          recordPrimary(parent, hit);
        }
      }
      if (matched) {
        const clean = raw.replace(/\s+/g, " ").trim();
        if (clean && !seenLines.has(clean)) {
          seenLines.add(clean);
          lines.push(clean);
          totalChars += clean.length;
        }
      }
    }
    node = walker.nextNode();
  }

  for (const el of root.querySelectorAll("button, a, [role='button'], [aria-label]")) {
    if (isHiddenElement(el) || el.closest(INK_EXCLUDED_SELECTOR)) continue;
    const r = el.getBoundingClientRect();
    const hit = intersect(boxBounds, r);
    if (!hit) continue;
    recordPrimary(el, hit);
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

  return { lines, controls, primaryEl };
}

export async function capturePageRegion(
  box: ViewportRect,
  appRoot: Element,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
): Promise<PickItem | null> {
  if (box.width < 8 || box.height < 8) return null;
  const boxArea = box.width * box.height;
  const boxBounds = toBounds(box);

  // 1. Check for a primary intersecting image or video crop.
  let bestImg: { el: HTMLImageElement; score: number } | null = null;
  for (const img of appRoot.querySelectorAll<HTMLImageElement>("img")) {
    if (isHiddenElement(img)) continue;
    if (img.closest(".agent-avatar, .avatar-user, .system-avatar")) continue;
    const r = img.getBoundingClientRect();
    const hit = intersect(boxBounds, r);
    if (!hit) continue;
    const hitArea = hit.width * hit.height;
    const imgArea = Math.max(1, r.width * r.height);
    if (hitArea / boxArea >= 0.35 || hitArea / imgArea >= 0.25) {
      if (!bestImg || hitArea > bestImg.score) bestImg = { el: img, score: hitArea };
    }
  }
  if (bestImg) {
    const captured = await captureImageCrop(bestImg.el, box, intent, agents, messages);
    if (captured) return captured;
  }

  for (const video of appRoot.querySelectorAll<HTMLVideoElement>("video")) {
    if (isHiddenElement(video)) continue;
    const r = video.getBoundingClientRect();
    const hit = intersect(boxBounds, r);
    if (!hit) continue;
    const hitArea = hit.width * hit.height;
    if (hitArea / boxArea >= 0.35) {
      const captured = await captureVideoCrop(video, box, intent, agents, messages);
      if (captured) return captured;
    }
  }

  // 2. Check for a primary intersecting Mermaid diagram.
  for (const mermaid of appRoot.querySelectorAll(".mermaid-block")) {
    if (isHiddenElement(mermaid)) continue;
    const r = mermaid.getBoundingClientRect();
    const hit = intersect(boxBounds, r);
    if (!hit) continue;
    if ((hit.width * hit.height) / boxArea >= 0.35) {
      const captured = captureMermaidRegion(mermaid, box, intent, agents, messages);
      if (captured) return captured;
    }
  }

  // 3. Structured arbitrary page region capture.
  const { lines, controls, primaryEl } = collectIntersectingTextAndControls(appRoot, box);
  let fallbackEl = primaryEl;
  if (!fallbackEl && typeof document.elementFromPoint === "function") {
    fallbackEl = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  }
  if (!lines.length && !controls.length && !fallbackEl) return null;

  const surface = surfaceLabelOf(fallbackEl);
  const appRect = appRoot.getBoundingClientRect();
  const crop = normalizeCrop(
    box,
    appRect.width > 0 && appRect.height > 0
      ? appRect
      : { left: 0, top: 0, width: window.innerWidth || 390, height: window.innerHeight || 844 },
  );

  const msgEl = fallbackEl?.closest(".message") ?? null;
  const msgId = msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : null;
  const msg = msgId ? messages.find((m) => m.id === msgId) : undefined;
  const author = msg ? messageAuthorOf(msg, agents) : surface;

  const bodyLines: string[] = [`[${surface} · ${formatCropPct(crop)}]`];
  if (lines.length > 0) bodyLines.push(lines.join("\n"));
  if (controls.length > 0) bodyLines.push(`控件：${controls.slice(0, 8).join("、")}`);

  const previewText =
    lines[0] ?? (controls.length > 0 ? `${surface}: ${controls[0]}` : `${surface} 选区`);

  return {
    key: `region:dom:${msgId ?? "page"}:${Date.now()}:${Math.round(crop.x * 1000)}:${Math.round(crop.y * 1000)}`,
    messageId: msgId ?? "__page__",
    blockPath: null,
    kind: "region",
    intent,
    author,
    markdown: bodyLines.join("\n"),
    preview: truncate(previewText),
    region: {
      surface,
      crop,
      hasVisual: false,
      messageRect: messageRectFor(msgEl, box),
    },
  };
}
