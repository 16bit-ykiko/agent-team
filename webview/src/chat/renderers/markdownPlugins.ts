import { createContext, useEffect, useState } from "react";
import type { Root, RootContent } from "hast";
import type { Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { rehypeCodeHighlight } from "../highlight";
import { FILE_EXT, FILE_NAME, parseFileRef } from "../fileRef";
import { createSlugger } from "../../documents/documentLinks";

export interface IssueRefs {
  pattern: RegExp;
  open: (id: string) => void;
}
export const IssueRefContext = createContext<IssueRefs | null>(null);

export const ISSUE_HREF = "#issue:";

export interface MdNode {
  type: string;
  value?: string;
  url?: string;
  depth?: number;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

export interface Found {
  index: number;
  text: string;
  url: string;
}

// Text nodes only: never inside code, nor inside a link of its own.
function linkText(node: MdNode, find: (text: string) => Found[]): void {
  if (!node.children || node.type === "link" || node.type === "linkReference") return;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || !child.value) {
      linkText(child, find);
      return [child];
    }
    const text = child.value;
    const parts: MdNode[] = [];
    let last = 0;
    for (const f of find(text)) {
      if (f.index > last) parts.push({ type: "text", value: text.slice(last, f.index) });
      parts.push({ type: "link", url: f.url, children: [{ type: "text", value: f.text }] });
      last = f.index + f.text.length;
    }
    if (parts.length === 0) return [child];
    if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
    return parts;
  });
}

export function remarkIssueRefs(pattern: RegExp) {
  const find = (text: string) =>
    [...text.matchAll(pattern)].map((m) => ({
      index: m.index,
      text: m[0],
      url: ISSUE_HREF + encodeURIComponent(m[0]),
    }));
  return () => (tree: MdNode) => linkText(tree, find);
}

// Where it is on (the board), file paths written in prose, not in code or a
// link ("见 notes/ideas.md。"), link to the file: those with a folder in
// them, as a file reference reads them, that it can open. A path in code
// or a link it cannot open is no link either.
export const ProsePathContext = createContext<((path: string) => boolean) | null>(null);

// A path may follow a word in Chinese ("见src/a.cpp"), but a slash right
// after one joins words ("孤儿/ABA/无上界"), it starts no absolute path.
const PROSE_PATH =
  /(?<![\w./~:#{}@$%+-])(?:~\/|\.{1,2}\/|(?<![\p{L}\p{N}])\/)?(?:[\w.-]+\/)+[\w.-]*(?::\d+(?:-\d+)?)?/gu;

function namesFile(segment: string): boolean {
  return FILE_EXT.test(segment) || (FILE_NAME.test(segment) && !segment.startsWith("."));
}

function onlyExtension(segment: string): boolean {
  return /^\.[^.]+$/.test(segment) && FILE_EXT.test(segment);
}

export function prosePaths(text: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(PROSE_PATH)) {
    // A sentence's own full stop is not part of the name.
    const t = m[0].replace(/[.:]+$/, "");
    const ref = parseFileRef(t);
    if (!ref || !ref.path.slice(0, -1).includes("/")) continue;
    // Words run on past a slash ("UTF-16/CRLF/代理对", "docs/{en,zh}/"), or
    // alternatives ("clice.toml/compile_commands.json", ".cppm/.cpp").
    const next = text.slice(m.index + m[0].length);
    if (ref.path.endsWith("/") && /^[\p{L}\p{N}{]/u.test(next)) continue;
    const segments = ref.path.split("/").filter(Boolean);
    if (segments.slice(0, -1).some(namesFile) || segments.some(onlyExtension)) continue;
    out.push({ index: m.index, text: t, url: t });
  }
  return out;
}

export function remarkProsePaths(accept: (path: string) => boolean) {
  const find = (text: string) =>
    prosePaths(text).filter((f) => accept(parseFileRef(f.text)?.path ?? f.text));
  return () => (tree: MdNode) => linkText(tree, find);
}

// GFM keeps HTML as it is, which shows escaped; agents break lines in a
// table cell or a list item with <br>, which is a line break.
const BR = /^<br\s*\/?>$/i;
function remarkHtmlBreaks() {
  const walk = (node: MdNode) => {
    for (const child of node.children ?? []) {
      if (child.type === "html" && BR.test(child.value?.trim() ?? "")) {
        child.type = "break";
        delete child.value;
      } else walk(child);
    }
  };
  return walk;
}

// Agents fold long detail into <details><summary>…</summary> … </details>.
// The tags arrive as block-level HTML nodes around the markdown between
// them; they become the two elements, and no other HTML gets through. One
// HTML block can hold several tags (folds back to back); a tag inside a
// sentence is text.
const DETAILS_TAG = /<details(\s+open)?\s*>|<\/details\s*>|<summary>([\s\S]*?)<\/summary>/gi;
// An opener stands alone on its line or right before its summary: "<details> is
// an HTML element" is prose.
const DETAILS_OPENS = /^<details(?:\s+open)?\s*>(?:[ \t]*(?:\n|$)|\s*<summary>)/i;
const DETAILS_GOES_ON = /^(?:<\/details\s*>|<summary>)/i;
const BLOCK_CONTAINERS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
function remarkDetails() {
  const prose = (value: string): MdNode[] =>
    value.trim() ? [{ type: "paragraph", children: [{ type: "text", value: value.trim() }] }] : [];
  const summary = (text: string): MdNode => ({
    type: "detailsSummary",
    data: { hName: "summary" },
    children: [{ type: "text", value: text }],
  });
  const walk = (node: MdNode) => {
    if (node.type === "list") node.children?.forEach(walk);
    if (!BLOCK_CONTAINERS.has(node.type) || !node.children) return;
    const top: MdNode[] = [];
    const outer: MdNode[][] = [];
    let into = top;
    // The fold just opened, while it still has only its stand-in summary.
    let untitled: MdNode[] | null = null;
    const fold = (html: string) => {
      let at = 0;
      for (const m of html.matchAll(DETAILS_TAG)) {
        into.push(...prose(html.slice(at, m.index)));
        at = m.index + m[0].length;
        if (m[0][1] === "/") {
          if (outer.length) into = outer.pop()!;
          else into.push(...prose(m[0]));
        } else if (m[0][1] === "d" || m[0][1] === "D") {
          const details: MdNode = {
            type: "details",
            data: { hName: "details", hProperties: m[1] ? { open: true } : {} },
            children: [summary("Details")],
          };
          into.push(details);
          outer.push(into);
          into = untitled = details.children!;
          continue;
        } else if (into === untitled && into.length === 1) {
          into[0] = summary(m[2].trim() || "Details");
        } else {
          into.push(...prose(m[0]));
        }
        untitled = null;
      }
      into.push(...prose(html.slice(at)));
      if (into.length > 1) untitled = null;
    };
    for (const child of node.children) {
      const html = child.type === "html" ? (child.value?.trim() ?? "") : null;
      if (
        html !== null &&
        (DETAILS_OPENS.test(html) || (outer.length && DETAILS_GOES_ON.test(html)))
      ) {
        fold(html);
        continue;
      }
      walk(child);
      into.push(child);
      untitled = null;
    }
    node.children = top;
  };
  return walk;
}

const ALERT_LABELS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

function remarkAlerts() {
  return (tree: MdNode, file?: { value?: unknown }) => {
    const rawSource = typeof file?.value === "string" ? file.value : null;
    const walk = (node: MdNode) => {
      if (!node.children) return;
      for (const child of node.children) {
        if (child.type === "blockquote" && child.children && child.children.length > 0) {
          const first = child.children[0];
          if (first.type === "paragraph" && first.children && first.children.length > 0) {
            const head = first.children[0];
            if (head.type === "text" && typeof head.value === "string") {
              const match = ALERT_MARKER.exec(head.value);
              if (match) {
                const startOff = head.position?.start?.offset;
                const escaped =
                  rawSource !== null && startOff !== undefined && rawSource[startOff] === "\\";
                if (!escaped) {
                  const kind = match[1].toLowerCase();
                  const rest = head.value.slice(match[0].length);
                  if (rest) {
                    head.value = rest;
                  } else {
                    first.children.shift();
                    if (first.children[0]?.type === "break") first.children.shift();
                    if (first.children.length === 0) child.children.shift();
                  }
                  child.data = {
                    ...child.data,
                    hProperties: {
                      ...(child.data?.hProperties ?? {}),
                      className: ["md-alert", `md-alert-${kind}`],
                      "data-alert-type": kind,
                    },
                  };
                  child.children.unshift({
                    type: "alertTitle",
                    data: { hName: "p", hProperties: { className: ["md-alert-title"] } },
                    children: [{ type: "text", value: ALERT_LABELS[kind] }],
                  });
                }
              }
            }
          }
        }
        walk(child);
      }
    };
    walk(tree);
  };
}

function mdNodeText(node: MdNode): string {
  if (typeof node.value === "string") return node.value;
  if (!node.children) return "";
  return node.children.map(mdNodeText).join("");
}

export function remarkHeadingSlugs(prefix: string) {
  return () => {
    const slug = createSlugger();
    const walk = (node: MdNode) => {
      if (node.type === "heading") {
        const idSlug = slug(mdNodeText(node));
        node.data = {
          ...node.data,
          hProperties: {
            ...(node.data?.hProperties ?? {}),
            id: `${prefix}-${idSlug}`,
            "data-md-slug": idSlug,
          },
        };
        return;
      }
      if (node.children) for (const child of node.children) walk(child);
    };
    return walk;
  };
}

// Scopes GFM footnote IDs and hrefs to a document instance so multiple open
// markdown previews never collide on global #user-content-fn-* IDs.
export function rehypeScopeFootnotes(prefix: string) {
  const scopeId = (id: string) =>
    id === "footnote-label" || id.startsWith("user-content-fn") ? `${prefix}-${id}` : id;
  const walk = (node: Root | RootContent) => {
    if (node.type === "element") {
      const props = (node.properties ?? {}) as Record<string, unknown>;
      if (typeof props.id === "string") {
        props.id = scopeId(props.id);
      }
      if (typeof props.href === "string" && props.href.startsWith("#")) {
        const frag = props.href.slice(1);
        const scoped = scopeId(frag);
        if (scoped !== frag) props.href = `#${scoped}`;
      }
      for (const attr of ["ariaDescribedBy", "ariaLabelledBy"] as const) {
        const val = props[attr];
        if (typeof val === "string") {
          props[attr] = scopeId(val);
        } else if (Array.isArray(val)) {
          props[attr] = (val as unknown[]).map((v) => (typeof v === "string" ? scopeId(v) : v));
        }
      }
      for (const child of node.children) walk(child);
    } else if (node.type === "root") {
      for (const child of node.children) walk(child);
    }
  };
  return () => (tree: Root) => walk(tree);
}

// CommonMark opens **…** only where the ** is not stuck between a letter
// and punctuation: in Chinese prose ("状态是**“done”**。") it stayed literal.
export const mdRemarkPlugins: Options["remarkPlugins"] = [
  remarkGfm,
  remarkCjkFriendly,
  remarkHtmlBreaks,
  remarkDetails,
  remarkAlerts,
];
// A row of text has no blocks to fold.
export const inlineRemarkPlugins: Options["remarkPlugins"] = [
  remarkGfm,
  remarkCjkFriendly,
  remarkHtmlBreaks,
];
export const mdRehypePlugins: Options["rehypePlugins"] = [rehypeCodeHighlight];

export interface MathPlugins {
  remark: Options["remarkPlugins"];
  rehype: Options["rehypePlugins"];
}
let mathPlugins: MathPlugins | null = null;
let mathLoading: Promise<MathPlugins> | null = null;

export function loadMath(): Promise<MathPlugins> {
  mathLoading ??= import("../mathPlugins").then(
    ({ mathRemark, mathRehype }) => {
      mathPlugins = {
        remark: [...mdRemarkPlugins!, [...mathRemark]],
        // KaTeX first: a ```math block must not reach the highlighter.
        rehype: [[...mathRehype], ...mdRehypePlugins!],
      };
      return mathPlugins;
    },
    (e: unknown) => {
      // Offline, or a chunk gone after a redeploy: the next block retries.
      mathLoading = null;
      throw e;
    },
  );
  return mathLoading;
}

// Plugins for text with math: null until KaTeX has loaded (the text shows
// its raw TeX meanwhile), then the block re-renders with them.
export function useMathPlugins(needed: boolean): MathPlugins | null {
  const [plugins, setPlugins] = useState(mathPlugins);
  useEffect(() => {
    if (needed && !plugins) loadMath().then(setPlugins, () => {});
  }, [needed, plugins]);
  return needed ? (plugins ?? mathPlugins) : null;
}
