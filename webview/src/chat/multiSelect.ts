import type { AgentInfo, Message } from "../state/useServer";
import { MARKDOWN_CHROME, codeText, fencedCode, selectionToMarkdown } from "./clipboard";
import { originLabel } from "./messages";
import {
  createTextAnchor,
  extractAnchorMarkdown,
  type Intent,
  type TextAnchor,
  type TextIndex,
} from "./textInk";

import type { RegionMeta } from "./regionCapture";

export type { Intent, TextAnchor, RegionMeta };

export type PickKind =
  | "text"
  | "region"
  | "message"
  | "list-item"
  | "paragraph"
  | "heading"
  | "code"
  | "mermaid"
  | "blockquote"
  | "table-row"
  | "media";

export interface PickItem {
  key: string;
  messageId: string;
  blockPath: string | null;
  kind: PickKind;
  intent: Intent;
  author: string;
  markdown: string;
  preview: string;
  anchor?: TextAnchor;
  region?: RegionMeta;
}

export const INTENT_ORDER: readonly Intent[] = ["adopt", "fix", "ask"];

export const INTENT_META: Record<
  Intent,
  { label: string; instruction: string; singlePrompt: string; color: string }
> = {
  ask: {
    label: "提问",
    instruction: "请解释这一点。",
    singlePrompt: "请解释这段内容。",
    color: "#e5c07b",
  },
  adopt: {
    label: "采纳",
    instruction: "请采用这个方案。",
    singlePrompt: "请采用这段方案。",
    color: "#98c379",
  },
  fix: {
    label: "修改",
    instruction: "请重新考虑或修改这里。",
    singlePrompt: "请重新考虑或修改这段内容。",
    color: "#e06c75",
  },
};

export const PICK_KIND_LABEL: Record<PickKind, string> = {
  text: "节选",
  region: "框选区域",
  message: "整条消息",
  "list-item": "列表项",
  paragraph: "段落",
  heading: "标题",
  code: "代码块",
  mermaid: "图表",
  blockquote: "引用块",
  "table-row": "表格行",
  media: "媒体",
};

const EXCLUDED_SELECTOR =
  ".step-group, .subagent-item, .banner, .forward-ref, .message-status, .working-indicator, .history-hint";

const CHROME_SELECTOR = MARKDOWN_CHROME;

const PREVIEW_MAX = 80;

export function wholePickKey(messageId: string): string {
  return `whole:${messageId}`;
}

export function blockPickKey(messageId: string, blockPath: string): string {
  return `block:${messageId}:${blockPath}`;
}

export function textPickKey(messageId: string, start: number, end: number): string {
  return `text:${messageId}:${start}:${end}`;
}

export function messageAuthorOf(msg: Message, agents: AgentInfo[]): string {
  if (msg.kind === "user") {
    return msg.from ? originLabel(msg.from) : "You";
  }
  const agent = agents.find((a) => a.id === msg.agentId);
  return agent?.name ?? "Agent";
}

export function recipientFor(
  agents: AgentInfo[],
  explicitText = "",
): { agent: AgentInfo | undefined; token: string | undefined } {
  const mentionTarget = explicitText.match(/(?:^|\s)@(\S+)/)?.[1];
  const agent =
    agents.find((a) => a.name === mentionTarget || a.id === mentionTarget) ??
    agents.find((a) => a.isDefault) ??
    agents[0];
  if (!agent) return { agent: undefined, token: undefined };
  const token = /\s/.test(agent.name) ? agent.id : agent.name;
  return { agent, token };
}

function truncatePreview(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > PREVIEW_MAX ? `${clean.slice(0, PREVIEW_MAX - 1)}…` : clean;
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? ""
  );
}

function basenameOf(path: string): string {
  const clean = path.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "";
}

function plainPreviewOf(el: Element, stripNestedLists = false): string {
  const clone = el.cloneNode(true) as Element;
  for (const node of clone.querySelectorAll(`${CHROME_SELECTOR}, annotation, .katex-mathml`))
    node.remove();
  if (stripNestedLists) {
    for (const list of clone.querySelectorAll("ul, ol")) list.remove();
  }
  const text = firstNonEmptyLine(clone.textContent ?? "") || (clone.textContent ?? "");
  if (!text && stripNestedLists) return plainPreviewOf(el, false);
  return truncatePreview(text);
}

function prepareCloneForMarkdown(el: Element): Element {
  const clone = el.cloneNode(true) as Element;
  for (const node of clone.querySelectorAll(CHROME_SELECTOR)) node.remove();
  for (const m of clone.querySelectorAll(".mermaid-block")) {
    const src = (
      m.getAttribute("data-mermaid-source") ??
      m.querySelector("code")?.textContent ??
      ""
    ).trim();
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.className = "language-mermaid";
    code.textContent = src;
    pre.appendChild(code);
    m.replaceWith(pre);
  }
  return clone;
}

function htmlToMarkdown(html: string, fallback: string): string {
  const md = selectionToMarkdown(html)?.trim();
  return md || fallback.trim();
}

function cleanCellMarkdown(cell: Element): string {
  const clone = prepareCloneForMarkdown(cell);
  const md = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
  return md
    .replace(/\s*\n\s*/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function extractBlockContent(
  el: Element,
  kind: Exclude<PickKind, "message" | "text" | "region">,
): { markdown: string; preview: string } {
  if (kind === "code") {
    if (el.classList.contains("code-card") && el.hasAttribute("data-code-source")) {
      const text = (el.getAttribute("data-code-source") ?? "").replace(/\r?\n$/, "");
      const lang = el.getAttribute("data-code-lang") ?? "";
      const markdown = fencedCode(text, lang);
      const first = firstNonEmptyLine(text) || "(empty code)";
      const preview = truncatePreview(lang ? `[${lang}] ${first}` : first);
      return { markdown, preview };
    }
    const code = el.querySelector("code") ?? el;
    const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9) ?? "";
    const text = codeText(code);
    const markdown = fencedCode(text, lang);
    const first = firstNonEmptyLine(text) || "(empty code)";
    const preview = truncatePreview(lang ? `[${lang}] ${first}` : first);
    return { markdown, preview };
  }

  if (kind === "mermaid") {
    const src = (
      el.getAttribute("data-mermaid-source") ??
      el.querySelector("code")?.textContent ??
      ""
    ).trim();
    const markdown = fencedCode(src, "mermaid");
    const preview = truncatePreview(`Mermaid: ${firstNonEmptyLine(src) || "diagram"}`);
    return { markdown, preview };
  }

  if (kind === "media") {
    if (el.classList.contains("media-image-wrap")) {
      const img = el.querySelector("img");
      const path = el.getAttribute("data-media-path") || img?.getAttribute("src") || "";
      const alt = img?.getAttribute("alt")?.trim() || "";
      const label = alt || basenameOf(path) || "image";
      return {
        markdown: `![${label}](${path})`,
        preview: truncatePreview(`🖼 ${label}`),
      };
    }
    if (el.classList.contains("file-video")) {
      const video = el.querySelector("video");
      const path = el.getAttribute("data-media-path") || video?.getAttribute("src") || "";
      const name = video?.getAttribute("aria-label")?.trim() || basenameOf(path) || "video";
      return {
        markdown: `[Video: ${name}](${path})`,
        preview: truncatePreview(`🎬 ${name}`),
      };
    }
    const audio = el.querySelector("audio");
    const path = el.getAttribute("data-media-path") || audio?.getAttribute("src") || "";
    const name = audio?.getAttribute("aria-label")?.trim() || basenameOf(path) || "audio";
    return {
      markdown: `[Audio: ${name}](${path})`,
      preview: truncatePreview(`🔊 ${name}`),
    };
  }

  if (kind === "table-row") {
    const cells = [...el.children]
      .filter((c) => c.tagName === "TD" || c.tagName === "TH")
      .map(cleanCellMarkdown);
    const table = el.closest("table");
    const headRow = table?.querySelector("thead tr");
    const headers = headRow
      ? [...headRow.children]
          .filter((c) => c.tagName === "TD" || c.tagName === "TH")
          .map(cleanCellMarkdown)
      : [];
    const markdown =
      headers.length > 0 && headers.length === cells.length
        ? [
            `| ${headers.join(" | ")} |`,
            `| ${headers.map(() => "---").join(" | ")} |`,
            `| ${cells.join(" | ")} |`,
          ].join("\n")
        : `| ${cells.join(" | ")} |`;
    const preview = truncatePreview(cells.filter(Boolean).join(" · ") || "表格行");
    return { markdown, preview };
  }

  if (kind === "list-item") {
    const clone = prepareCloneForMarkdown(el);
    let taskPrefix = "";
    const firstCheckbox = clone.querySelector(
      ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
    );
    if (firstCheckbox instanceof HTMLInputElement) {
      taskPrefix = firstCheckbox.checked ? "[x] " : "[ ] ";
      firstCheckbox.remove();
    }
    const md = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
    const markdown = `${taskPrefix}${md}`.trim();
    const preview =
      truncatePreview(`${taskPrefix}${plainPreviewOf(el, true)}`) || PICK_KIND_LABEL[kind];
    return { markdown, preview };
  }

  if (kind === "heading" || kind === "blockquote") {
    const clone = prepareCloneForMarkdown(el);
    const markdown = htmlToMarkdown(clone.outerHTML, clone.textContent ?? "");
    const preview = plainPreviewOf(el) || PICK_KIND_LABEL[kind];
    return { markdown, preview };
  }

  const clone = prepareCloneForMarkdown(el);
  const markdown = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
  const preview = plainPreviewOf(el) || PICK_KIND_LABEL[kind];
  return { markdown, preview };
}

export function buildWholeMessagePick(
  msg: Message,
  agents: AgentInfo[],
  intent: Intent = "ask",
): PickItem {
  const author = messageAuthorOf(msg, agents);
  const body = (msg.content ?? "").trim();
  const imageLines = (msg.images ?? []).map((img) => `![${img.name || "image"}](${img.url})`);
  const markdown = [body, ...imageLines].filter(Boolean).join("\n\n");
  const rawPreview =
    firstNonEmptyLine(body) || (imageLines.length > 0 ? `🖼 ${msg.images![0].name}` : "");
  const preview = truncatePreview(rawPreview.replace(/[*_`#>]/g, "")) || "整条消息";
  return {
    key: wholePickKey(msg.id),
    messageId: msg.id,
    blockPath: null,
    kind: "message",
    intent,
    author,
    markdown,
    preview,
  };
}

export function buildTextPick(
  msg: Message,
  agents: AgentInfo[],
  index: TextIndex,
  start: number,
  end: number,
  intent: Intent = "ask",
  blockPath?: string | null,
): PickItem | null {
  const anchor = createTextAnchor(index, start, end, blockPath ?? undefined);
  if (!anchor) return null;
  const author = messageAuthorOf(msg, agents);
  const { markdown, preview } = extractAnchorMarkdown(index, anchor.start, anchor.end);
  return {
    key: textPickKey(msg.id, anchor.start, anchor.end),
    messageId: msg.id,
    blockPath: blockPath ?? null,
    kind: "text",
    intent,
    author,
    markdown: markdown || anchor.exact,
    preview: truncatePreview(preview || anchor.exact) || "节选",
    anchor,
  };
}

export function domPathOf(msgEl: Element, target: Element): string | null {
  const container = target.closest(".message-content, .msg-images");
  if (!container || !msgEl.contains(container)) return null;
  const prefix = container.classList.contains("msg-images") ? "i:" : "c:";
  const indices: number[] = [];
  let cur: Element | null = target;
  while (cur && cur !== container) {
    const parent: Element | null = cur.parentElement;
    if (!parent) return null;
    const idx = Array.prototype.indexOf.call(parent.children, cur);
    if (idx < 0) return null;
    indices.push(idx);
    cur = parent;
  }
  if (cur !== container) return null;
  indices.reverse();
  return prefix + indices.join(".");
}

export function resolveDomPath(msgEl: Element, path: string): Element | null {
  let root: Element | null = null;
  let raw = path;
  if (path.startsWith("c:")) {
    root = msgEl.querySelector(".message-content");
    raw = path.slice(2);
  } else if (path.startsWith("i:")) {
    root = msgEl.querySelector(".msg-images");
    raw = path.slice(2);
  } else {
    return null;
  }
  if (!root || !raw) return null;
  let cur: Element = root;
  for (const part of raw.split(".")) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0 || idx >= cur.children.length) return null;
    cur = cur.children[idx];
  }
  return cur;
}

export interface ResolvedPickTarget {
  element: Element;
  kind: Exclude<PickKind, "message" | "text" | "region">;
  blockPath: string;
}

export function resolveMediaPickTarget(
  rawTarget: EventTarget | null,
  msgEl: Element,
): ResolvedPickTarget | null {
  const start =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  if (!start || !msgEl.contains(start)) return null;
  if (start.closest(EXCLUDED_SELECTOR)) return null;
  const mediaEl = start.closest(".media-image-wrap, .file-video, .file-audio, .mermaid-block");
  if (!mediaEl || !msgEl.contains(mediaEl)) return null;
  const blockPath = domPathOf(msgEl, mediaEl);
  if (!blockPath) return null;
  return {
    element: mediaEl,
    kind: mediaEl.matches(".mermaid-block") ? "mermaid" : "media",
    blockPath,
  };
}

export function resolvePickTarget(
  rawTarget: EventTarget | null,
  msgEl: Element,
): ResolvedPickTarget | null {
  const start =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  if (!start || !msgEl.contains(start)) return null;
  if (start.closest(EXCLUDED_SELECTOR)) return null;
  if (start.closest("summary")) return null;
  const container = start.closest(".message-content, .msg-images");
  if (!container || !msgEl.contains(container)) return null;

  let cur: Element | null = start;
  while (cur && cur !== container) {
    let kind: Exclude<PickKind, "message" | "text" | "region"> | null = null;
    if (cur.matches(".media-image-wrap, .file-video, .file-audio")) {
      kind = "media";
    } else if (cur.matches(".mermaid-block")) {
      kind = "mermaid";
    } else if (cur.matches(".code-card, .code-block")) {
      kind = "code";
    } else if (cur.tagName === "PRE" && !cur.closest(".code-card, .code-block, .mermaid-block")) {
      kind = "code";
    } else if (cur.tagName === "TR" && cur.parentElement?.tagName === "TBODY") {
      kind = "table-row";
    } else if (cur.tagName === "LI") {
      kind = "list-item";
    } else if (/^H[1-6]$/.test(cur.tagName)) {
      kind = "heading";
    } else if (cur.tagName === "BLOCKQUOTE") {
      kind = "blockquote";
    } else if (cur.tagName === "P") {
      const parentTag = cur.parentElement?.tagName;
      if (parentTag !== "LI" && parentTag !== "BLOCKQUOTE") {
        kind = "paragraph";
      }
    }
    if (kind) {
      const blockPath = domPathOf(msgEl, cur);
      if (!blockPath) return null;
      return { element: cur, kind, blockPath };
    }
    cur = cur.parentElement;
  }
  return null;
}

export function buildBlockPick(
  msg: Message,
  agents: AgentInfo[],
  target: ResolvedPickTarget,
  intent: Intent = "ask",
): PickItem {
  const author = messageAuthorOf(msg, agents);
  const { markdown, preview } = extractBlockContent(target.element, target.kind);
  return {
    key: blockPickKey(msg.id, target.blockPath),
    messageId: msg.id,
    blockPath: target.blockPath,
    kind: target.kind,
    intent,
    author,
    markdown,
    preview,
  };
}

function rebuildTextSlice(
  base: PickItem,
  start: number,
  end: number,
  index?: TextIndex | null,
): PickItem | null {
  if (end <= start) return null;
  if (index) {
    const anchor = createTextAnchor(index, start, end, base.blockPath ?? undefined);
    if (!anchor) return null;
    const { markdown, preview } = extractAnchorMarkdown(index, anchor.start, anchor.end);
    return {
      ...base,
      key: textPickKey(base.messageId, anchor.start, anchor.end),
      markdown: markdown || anchor.exact,
      preview: truncatePreview(preview || anchor.exact) || "节选",
      anchor,
    };
  }
  if (!base.anchor) return null;
  const relStart = Math.max(0, start - base.anchor.start);
  const relEnd = Math.min(base.anchor.exact.length, end - base.anchor.start);
  const exact = base.anchor.exact.slice(relStart, relEnd);
  if (!exact.trim()) return null;
  const nextStart = base.anchor.start + relStart;
  const nextEnd = base.anchor.start + relEnd;
  const prefix =
    relStart > 0
      ? (base.anchor.prefix + base.anchor.exact.slice(0, relStart)).slice(-24)
      : base.anchor.prefix;
  const suffix =
    relEnd < base.anchor.exact.length
      ? (base.anchor.exact.slice(relEnd) + base.anchor.suffix).slice(0, 24)
      : base.anchor.suffix;
  return {
    ...base,
    key: textPickKey(base.messageId, nextStart, nextEnd),
    markdown: exact.trim(),
    preview: truncatePreview(exact) || "节选",
    anchor: {
      ...base.anchor,
      start: nextStart,
      end: nextEnd,
      exact,
      prefix,
      suffix,
    },
  };
}

function mergeTwoTextPicks(a: PickItem, b: PickItem, index?: TextIndex | null): PickItem {
  if (!a.anchor || !b.anchor) return b;
  const start = Math.min(a.anchor.start, b.anchor.start);
  const end = Math.max(a.anchor.end, b.anchor.end);
  if (index) {
    const rebuilt = rebuildTextSlice(b, start, end, index);
    if (rebuilt) return rebuilt;
  }
  const first = a.anchor.start <= b.anchor.start ? a : b;
  const second = first === a ? b : a;
  const overlap = Math.max(0, first.anchor!.end - second.anchor!.start);
  const exact =
    second.anchor!.end <= first.anchor!.end
      ? first.anchor!.exact
      : first.anchor!.exact + second.anchor!.exact.slice(overlap);
  const suffix =
    second.anchor!.end >= first.anchor!.end ? second.anchor!.suffix : first.anchor!.suffix;
  return {
    ...b,
    key: textPickKey(b.messageId, start, end),
    markdown: exact.trim(),
    preview: truncatePreview(exact) || "节选",
    anchor: {
      messageId: b.messageId,
      start,
      end,
      exact,
      prefix: first.anchor!.prefix,
      suffix,
      ...(first.anchor!.blockPath ? { blockPath: first.anchor!.blockPath } : {}),
    },
  };
}

export function applyTextHighlight(
  picks: PickItem[],
  incoming: PickItem,
  index?: TextIndex | null,
): PickItem[] {
  if (!incoming.anchor) return togglePick(picks, incoming);
  let merged = incoming;
  const next: PickItem[] = [];
  let insertAt = -1;

  for (const item of picks) {
    if (item.messageId !== incoming.messageId || !item.anchor) {
      next.push(item);
      continue;
    }
    const a = item.anchor;
    const b = merged.anchor!;
    if (item.intent === incoming.intent) {
      if (a.start <= b.end && b.start <= a.end) {
        if (insertAt < 0) insertAt = next.length;
        merged = mergeTwoTextPicks(item, merged, index);
        continue;
      }
      next.push(item);
      continue;
    }
    // Different intent: split/replace overlapping region so colors never stack.
    if (a.start < b.end && b.start < a.end) {
      if (a.start < b.start) {
        const left = rebuildTextSlice(item, a.start, b.start, index);
        if (left) next.push(left);
      }
      if (a.end > b.end) {
        const right = rebuildTextSlice(item, b.end, a.end, index);
        if (right) next.push(right);
      }
      continue;
    }
    next.push(item);
  }

  if (insertAt >= 0) next.splice(insertAt, 0, merged);
  else next.push(merged);
  return next;
}

export function recolorPick(
  picks: PickItem[],
  key: string,
  intent: Intent,
  index?: TextIndex | null,
): PickItem[] {
  const target = picks.find((p) => p.key === key);
  if (!target || target.intent === intent) return picks;
  const updated: PickItem = { ...target, intent };
  if (!updated.anchor) {
    return picks.map((p) => (p.key === key ? updated : p));
  }
  const rest = picks.filter((p) => p.key !== key);
  return applyTextHighlight(rest, updated, index);
}

export function togglePick(picks: PickItem[], item: PickItem): PickItem[] {
  const idx = picks.findIndex((p) => p.key === item.key);
  if (idx >= 0) return [...picks.slice(0, idx), ...picks.slice(idx + 1)];
  return [...picks, item];
}

export function movePick(picks: PickItem[], fromIndex: number, delta: -1 | 1): PickItem[] {
  const toIndex = fromIndex + delta;
  if (fromIndex < 0 || fromIndex >= picks.length || toIndex < 0 || toIndex >= picks.length) {
    return picks;
  }
  const next = [...picks];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  return next;
}

function quoteLines(markdown: string, indent = ""): string {
  return markdown
    .split("\n")
    .map((line) => (line.length > 0 ? `${indent}> ${line}` : `${indent}>`))
    .join("\n");
}

function hasMentionToken(text: string): boolean {
  return /(?:^|\s)@\S+/.test(text);
}

export function formatPicksMessage(
  picks: PickItem[],
  note = "",
  recipientToken?: string,
  snapshotPath?: string | null,
): string {
  const trimmedNote = note.trim();
  if (picks.length === 0) return trimmedNote;

  let mentionHeader = "";
  let bodyNote = trimmedNote;
  const leadingMention = trimmedNote.match(/^(@\S+)(?:\s+([\s\S]*))?$/);
  if (leadingMention) {
    mentionHeader = leadingMention[1];
    bodyNote = (leadingMention[2] ?? "").trim();
  }

  let body: string;
  if (picks.length === 1 && !bodyNote) {
    const only = picks[0];
    const intent = only.intent ?? "ask";
    const quoted = only.markdown.trim() ? quoteLines(only.markdown.trim()) : `> ${only.preview}`;
    body = `${INTENT_META[intent].singlePrompt}\n\n${quoted}`;
    if (snapshotPath) {
      body += `\n\nDOM/HTML 快照：\`${snapshotPath}\``;
    }
  } else {
    const numbered = picks.map((pick, idx) => ({ pick, num: idx + 1 }));
    const groups: string[] = [];
    for (const intent of INTENT_ORDER) {
      const group = numbered.filter(({ pick }) => (pick.intent ?? "ask") === intent);
      if (group.length === 0) continue;
      const meta = INTENT_META[intent];
      const entries = group.map(({ pick, num }) => {
        const quoted = pick.markdown.trim()
          ? quoteLines(pick.markdown.trim(), "  ")
          : `  > ${pick.preview}`;
        return `- [${num}] ${meta.instruction}\n${quoted}`;
      });
      groups.push(`### ${meta.label}\n${entries.join("\n")}`);
    }
    const sections = ["请根据以下标注处理。引用内容是上下文，标注意图是我的要求。", ...groups];
    if (snapshotPath) sections.push(`DOM/HTML 快照：\`${snapshotPath}\``);
    if (bodyNote) sections.push(`### 补充说明\n${bodyNote}`);
    body = sections.join("\n\n");
  }

  if (!mentionHeader && recipientToken && hasMentionToken(body)) {
    mentionHeader = `@${recipientToken}`;
  }
  return mentionHeader ? `${mentionHeader}\n\n${body}` : body;
}
