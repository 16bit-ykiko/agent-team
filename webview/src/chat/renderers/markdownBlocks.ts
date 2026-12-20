import { createContext } from "react";
import { planMarkdown, type MarkdownPlan } from "../markdownFences";

// True inside the last block of a streaming message whose trailing code fence
// has not closed yet: Mermaid waits for the closing fence before rendering.
export const UnclosedFenceContext = createContext(false);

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

export function partitionMarkdown(plan: MarkdownPlan): string[] {
  const { text, fences } = plan;
  if (WHOLE_ONLY.test(text)) return [text];

  const lines: Array<{ start: number; end: number; text: string }> = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      lines.push({ start: lineStart, end: i, text: text.slice(lineStart, i) });
      lineStart = i + 1;
    }
  }

  const blocks: string[] = [];
  let start = 0;
  let fenceIdx = 0;
  let mathClose: string | null = null;
  let afterBlank = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    while (fenceIdx < fences.length && fences[fenceIdx].end < line.start) fenceIdx++;
    const activeFence = fenceIdx < fences.length ? fences[fenceIdx] : null;
    const inFence =
      activeFence !== null && line.start >= activeFence.start && line.start <= activeFence.end;

    if (inFence) {
      if (afterBlank && line.start === activeFence.start && !CONTINUES.test(line.text)) {
        blocks.push(
          lines
            .slice(start, i)
            .map((l) => l.text)
            .join("\n"),
        );
        start = i;
      }
      afterBlank = false;
      continue;
    }

    if (mathClose) {
      if (line.text.trimEnd().endsWith(mathClose)) mathClose = null;
      continue;
    }

    if (!line.text.trim()) {
      afterBlank = true;
      continue;
    }
    if (afterBlank && !CONTINUES.test(line.text)) {
      blocks.push(
        lines
          .slice(start, i)
          .map((l) => l.text)
          .join("\n"),
      );
      start = i;
    }
    afterBlank = false;
    const math = MATH_OPEN.exec(line.text);
    const closer = math?.[1] === "$$" ? "$$" : "\\]";
    if (math && !math[2].trimEnd().endsWith(closer)) mathClose = closer;
  }

  blocks.push(
    lines
      .slice(start)
      .map((l) => l.text)
      .join("\n"),
  );
  return blocks;
}

// Splits markdown at blank lines outside code fences, only where a single
// parse would also start a new top-level block, so rendering the pieces one
// after another gives the same output as rendering the whole.
export function markdownBlocks(text: string): string[] {
  return partitionMarkdown(planMarkdown(text));
}

// True when a markdown snippet ends inside an unclosed fenced code block.
export function hasUnclosedFence(text: string): boolean {
  return planMarkdown(text).unclosedFence !== null;
}
