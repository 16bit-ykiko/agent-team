import { createContext } from "react";

// True inside the last block of a streaming message whose trailing code fence
// has not closed yet: Mermaid waits for the closing fence before rendering.
export const UnclosedFenceContext = createContext(false);

// A backtick fence's info string cannot contain a backtick: "```x``` y" is
// inline code, not a fence.
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
// Display math may hold blank lines: $$ or \[ starting a line and not
// closed on it runs to a line that ends with $$ or \].
const MATH_OPEN = /^\s*(\$\$|\\\[)(.*)$/;
// Indented (list item continuation, indented code) or a list item: after a
// blank line these can still belong to the block before.
const CONTINUES = /^(\s|[-*+](\s|$)|\d{1,9}[.)](\s|$))/;
// Link and footnote definitions resolve across the whole text, from inside
// quotes and list items too; HTML blocks of CommonMark types 1-5 (<pre>,
// <script>, <style>, <textarea>, comments, <?, <!X, CDATA) run across blank
// lines; a <details> fold holds the blocks up to its </details>. Text with
// any of these is parsed whole.
const WHOLE_ONLY = new RegExp(
  [
    /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[[^\]]+\]:/.source,
    /^ {0,3}(?:<(?:script|pre|style|textarea)(?:\s|>|$)|<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.source,
    /^ {0,3}(?:>[ \t]?)*<details[\s>]/.source,
  ].join("|"),
  "im",
);

// Splits markdown at blank lines outside code fences, only where a single
// parse would also start a new top-level block, so rendering the pieces one
// after another gives the same output as rendering the whole.
export function markdownBlocks(text: string): string[] {
  if (WHOLE_ONLY.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  let mathClose: string | null = null;
  let afterBlank = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (mathClose) {
      if (line.trimEnd().endsWith(mathClose)) mathClose = null;
      continue;
    }
    if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }
    if (afterBlank && !CONTINUES.test(line)) {
      blocks.push(lines.slice(start, i).join("\n"));
      start = i;
    }
    afterBlank = false;
    const math = MATH_OPEN.exec(line);
    const closer = math?.[1] === "$$" ? "$$" : "\\]";
    if (math && !math[2].trimEnd().endsWith(closer)) mathClose = closer;
    else fence = FENCE_OPEN.exec(line)?.[1] ?? null;
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

// True when a markdown snippet ends inside an unclosed fenced code block.
export function hasUnclosedFence(text: string): boolean {
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = null;
    } else {
      fence = FENCE_OPEN.exec(line)?.[1] ?? null;
    }
  }
  return fence !== null;
}
