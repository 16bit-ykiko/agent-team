import type { AgentInfo, Message } from "../state/useServer";
import { codeText, selectionToMarkdown } from "./clipboard";
import { originLabel } from "./messages";

export type PickKind =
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
  author: string;
  markdown: string;
  preview: string;
}

export const PICK_KIND_LABEL: Record<PickKind, string> = {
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
  ".pick-msg-toggle, .step-group, .subagent-item, .banner, .forward-ref, .message-status, .working-indicator, .history-hint";

const CHROME_SELECTOR = ".copy-btn, .mermaid-bar, .mermaid-actions, .media-meta-bar";

const PREVIEW_MAX = 80;

export function wholePickKey(messageId: string): string {
  return `whole:${messageId}`;
}

export function blockPickKey(messageId: string, blockPath: string): string {
  return `block:${messageId}:${blockPath}`;
}

export function messageAuthorOf(msg: Message, agents: AgentInfo[]): string {
  if (msg.kind === "user") {
    return msg.from ? originLabel(msg.from) : "You";
  }
  const agent = agents.find((a) => a.id === msg.agentId);
  return agent?.name ?? "Agent";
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
  for (const node of clone.querySelectorAll(`${CHROME_SELECTOR}, annotation`)) node.remove();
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

function fencedCode(code: string, lang: string): string {
  const longest = (code.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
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
  kind: Exclude<PickKind, "message">,
): { markdown: string; preview: string } {
  if (kind === "code") {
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

export function buildWholeMessagePick(msg: Message, agents: AgentInfo[]): PickItem {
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
    author,
    markdown,
    preview,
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
  kind: Exclude<PickKind, "message">;
  blockPath: string;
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
    let kind: Exclude<PickKind, "message"> | null = null;
    if (cur.matches(".media-image-wrap, .file-video, .file-audio")) {
      kind = "media";
    } else if (cur.matches(".mermaid-block")) {
      kind = "mermaid";
    } else if (cur.matches(".code-block")) {
      kind = "code";
    } else if (cur.tagName === "PRE" && !cur.closest(".code-block, .mermaid-block")) {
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
): PickItem {
  const author = messageAuthorOf(msg, agents);
  const { markdown, preview } = extractBlockContent(target.element, target.kind);
  return {
    key: blockPickKey(msg.id, target.blockPath),
    messageId: msg.id,
    blockPath: target.blockPath,
    kind: target.kind,
    author,
    markdown,
    preview,
  };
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

export function syncPickHighlights(container: Element | null, picks: PickItem[]): void {
  if (!container) return;
  for (const prev of container.querySelectorAll("[data-pick-selected]")) {
    prev.removeAttribute("data-pick-selected");
    prev.removeAttribute("data-pick-order");
  }
  for (const prevCell of container.querySelectorAll("[data-pick-row-order]")) {
    prevCell.removeAttribute("data-pick-row-order");
  }
  if (picks.length === 0) return;
  for (let i = 0; i < picks.length; i++) {
    const pick = picks[i];
    if (!pick.blockPath) continue;
    const msgEl = document.getElementById(`msg-${pick.messageId}`);
    if (!msgEl || !container.contains(msgEl)) continue;
    const target = resolveDomPath(msgEl, pick.blockPath);
    if (!target) continue;
    const order = String(i + 1);
    target.setAttribute("data-pick-selected", "true");
    target.setAttribute("data-pick-order", order);
    if (target.tagName === "TR" && target.firstElementChild) {
      target.firstElementChild.setAttribute("data-pick-row-order", order);
    }
  }
}

function quoteLines(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

export function formatPicksMessage(picks: PickItem[], note = ""): string {
  const trimmedNote = note.trim();
  if (picks.length === 0) return trimmedNote;

  let mentionHeader = "";
  let bodyNote = trimmedNote;
  const leadingMention = trimmedNote.match(/^(@\S+)(?:\s+([\s\S]*))?$/);
  if (leadingMention) {
    mentionHeader = leadingMention[1];
    bodyNote = (leadingMention[2] ?? "").trim();
  }

  const blocks = picks.map((pick, idx) => {
    const header = `> **[${idx + 1}] ${pick.author}**`;
    const body = pick.markdown.trim() ? quoteLines(pick.markdown.trim()) : `> ${pick.preview}`;
    return `${header}\n${body}`;
  });

  const sections: string[] = [];
  if (mentionHeader) sections.push(mentionHeader);
  sections.push(blocks.join("\n\n"));
  if (bodyNote) sections.push(bodyNote);
  return sections.join("\n\n");
}
