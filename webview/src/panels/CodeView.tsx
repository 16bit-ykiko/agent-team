import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { highlightTree } from "../chat/highlight";
import type { FileRef } from "../chat/fileRef";
import { pickLines, textOffset, useSelectedLines, type PickedLines } from "./selection";

export interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

// `ref`: a note's notes/... path, its notes/... links being the project's.
export type FileView = (
  | { kind: "dir"; path: string; entries: DirEntry[]; truncated: boolean }
  | { kind: "text"; path: string; size: number; content: string; truncated: boolean }
  | { kind: "image" | "video" | "audio" | "binary"; path: string; size: number }
) & { ref?: string };

// Fixed so the line gutter, the code and the target-line band stay aligned.
const LINE_HEIGHT = 18;
// Highlighting a huge file blocks the main thread; beyond this it is plain.
const HIGHLIGHT_LIMIT = 300_000;

const LANG_BY_EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonl: "json",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  mkd: "markdown",
  mdown: "markdown",
  rmd: "markdown",
  c: "c",
  h: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  cs: "csharp",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  lua: "lua",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  yaml: "yaml",
  yml: "yaml",
  css: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  diff: "diff",
  patch: "diff",
};

export function languageFor(path: string): string | null {
  const name = path.split("/").pop() ?? "";
  if (/^(GNU)?makefile$/i.test(name)) return "makefile";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return Object.hasOwn(LANG_BY_EXT, ext) ? LANG_BY_EXT[ext] : null;
}

export function CodeView({
  content,
  lang,
  target,
  jumpSeq,
  onPick,
}: {
  content: string;
  lang: string | null;
  target: FileRef;
  jumpSeq?: number;
  onPick?: (lines: PickedLines | null) => void;
}) {
  const lines = useMemo(() => {
    const n = content.split("\n").length;
    return content.endsWith("\n") ? n - 1 : n;
  }, [content]);
  const body = useMemo((): ReactNode => {
    if (!lang || content.length > HIGHLIGHT_LIMIT) return content;
    const tree = highlightTree(lang, content);
    // Its typings name the global JSX namespace React 19 no longer has.
    return tree ? (toJsxRuntime(tree, { Fragment, jsx, jsxs }) as ReactNode) : content;
  }, [content, lang]);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (target.line && scroller.current) {
      scroller.current.scrollTop = Math.max(0, (target.line - 4) * LINE_HEIGHT);
    }
  }, [target.line, content, jumpSeq]);
  const gutter = useMemo(() => Array.from({ length: lines }, (_, i) => i + 1).join("\n"), [lines]);
  const text = useRef<HTMLPreElement>(null);
  const read = useCallback(
    (range: Range) => {
      const pre = text.current;
      return (
        pre && pickLines(content, textOffset(pre, range, "start"), textOffset(pre, range, "end"))
      );
    },
    [content],
  );
  useSelectedLines(text, read, onPick);
  return (
    <div className="code-view" ref={scroller}>
      <div className="code-view-inner">
        {target.line && (
          <div
            className="code-mark"
            style={{
              top: (target.line - 1) * LINE_HEIGHT,
              height: ((target.endLine ?? target.line) - target.line + 1) * LINE_HEIGHT,
            }}
          />
        )}
        <div className="code-gutter" aria-hidden="true">
          {gutter}
        </div>
        <pre className="code-text hljs" ref={text}>
          <code>{body}</code>
        </pre>
      </div>
    </div>
  );
}
