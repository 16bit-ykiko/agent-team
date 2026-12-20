const MARKDOWN_LANGUAGES = new Set(["markdown", "md", "mdx", "mkd", "mdown", "rmd"]);

export function isMarkdownLanguage(language: string): boolean {
  return MARKDOWN_LANGUAGES.has(language.trim().toLowerCase());
}

export interface FenceRange {
  start: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  marker: "`" | "~";
  length: number;
  language: string;
  closed: boolean;
  repaired: boolean;
}

export interface MarkdownPlan {
  text: string;
  fences: readonly FenceRange[];
  unclosedFence: FenceRange | null;
}

interface RawLine {
  start: number;
  end: number;
  raw: string;
}

interface ParsedFence {
  quotePrefix: string;
  indent: number;
  marker: "`" | "~";
  length: number;
  info: string;
  language: string;
  bare: boolean;
  markerStart: number;
}

interface FenceFrame {
  kind: "markdown" | "literal";
  marker: "`" | "~";
  length: number;
  indent: number;
  quotePrefix: string;
}

interface FenceEdit {
  start: number;
  end: number;
  replacement: string;
}

const QUOTE_PREFIX = /^((?: {0,3}>[ \t]?)*)/;
const FENCE_BODY = /^([ ]*)(`{3,}|~{3,})(.*?)\r?$/;
const LIST_ITEM_PREFIX = /^[ ]*(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+)/;

function splitLines(source: string): RawLine[] {
  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i <= source.length; i++) {
    if (i === source.length || source[i] === "\n") {
      lines.push({ start, end: i, raw: source.slice(start, i) });
      start = i + 1;
    }
  }
  return lines;
}

function parseFenceLine(raw: string, maxIndent: number): ParsedFence | null {
  const qm = QUOTE_PREFIX.exec(raw);
  const quotePrefix = qm ? qm[1] : "";
  const rest = raw.slice(quotePrefix.length);
  const fm = FENCE_BODY.exec(rest);
  if (!fm) return null;
  const indent = fm[1].length;
  if (indent > maxIndent) return null;
  const marker = fm[2][0] as "`" | "~";
  const length = fm[2].length;
  const info = fm[3];
  if (marker === "`" && info.includes("`")) return null;
  const trimmed = info.trim();
  const bare = trimmed === "";
  const language = bare ? "" : (trimmed.split(/\s+/)[0] ?? "");
  return {
    quotePrefix,
    indent,
    marker,
    length,
    info: trimmed,
    language,
    bare,
    markerStart: quotePrefix.length + indent,
  };
}

function quoteDepth(prefix: string): number {
  let n = 0;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] === ">") n++;
  return n;
}

function stripOuterQuote(raw: string, outerDepth: number): string | null {
  if (outerDepth === 0) return raw;
  let pos = 0;
  for (let d = 0; d < outerDepth; d++) {
    let spaces = 0;
    while (pos < raw.length && raw[pos] === " " && spaces < 3) {
      pos++;
      spaces++;
    }
    if (raw[pos] !== ">") return null;
    pos++;
    if (raw[pos] === " " || raw[pos] === "\t") pos++;
  }
  return raw.slice(pos);
}

function isClosingFor(token: ParsedFence, frame: FenceFrame): boolean {
  if (!token.bare) return false;
  if (quoteDepth(token.quotePrefix) !== quoteDepth(frame.quotePrefix)) return false;
  if (token.marker !== frame.marker || token.length < frame.length) return false;
  return token.indent <= frame.indent + 3;
}

function isBareOuterCloseCandidate(
  bodyLine: string,
): { length: number; indent: number; markerStart: number } | null {
  const fm = FENCE_BODY.exec(bodyLine);
  if (!fm) return null;
  const indent = fm[1].length;
  const marker = fm[2][0];
  if (marker !== "`" || indent > 3) return null;
  if (fm[3].trim() !== "") return null;
  return { length: fm[2].length, indent, markerStart: indent };
}

// Conservative lookahead for an unlabeled inner ``` inside a 3-backtick markdown
// block: only treat a bare ``` as opening an inner child when strong structural
// evidence shows an outer closing ``` follows it.
function isConfidentUnlabeledChild(
  lines: RawLine[],
  at: number,
  open: ParsedFence,
  outerDepth: number,
  candidate: ParsedFence,
  firstContentLine: number,
  sawLabeledChild: boolean,
): boolean {
  // 1) Deeper indentation than the outer fence (e.g. list item body) with a
  // matching indented closer and a later root-level closer.
  if (candidate.indent > open.indent && candidate.quotePrefix === "") {
    let childClose = -1;
    for (let k = at + 1; k < lines.length; k++) {
      const body = stripOuterQuote(lines[k].raw, outerDepth);
      if (body === null) break;
      const tok = parseFenceLine(body, 12);
      if (!tok || !tok.bare || tok.marker !== "`" || tok.quotePrefix !== "") continue;
      if (tok.indent >= candidate.indent && tok.length >= candidate.length) {
        childClose = k;
        break;
      }
      if (tok.indent <= open.indent && tok.length >= open.length) {
        return false;
      }
    }
    if (childClose >= 0) {
      for (let k = childClose + 1; k < lines.length; k++) {
        const body = stripOuterQuote(lines[k].raw, outerDepth);
        if (body === null) break;
        const tok = parseFenceLine(body, 3);
        if (tok && tok.bare && tok.marker === "`" && tok.quotePrefix === "" && tok.length >= 3) {
          return true;
        }
      }
    }
    return false;
  }

  // 2) First non-blank line of the markdown block, OR after a labeled child has
  // already been seen: require a non-empty child body followed by two bare ```
  // closers with only blank lines between them (inner close + outer close).
  if (at === firstContentLine || sawLabeledChild) {
    let sawBodyLine = false;
    for (let k = at + 1; k < lines.length; k++) {
      const body = stripOuterQuote(lines[k].raw, outerDepth);
      if (body === null) break;
      const tok = parseFenceLine(body, 3);
      if (tok && tok.bare && tok.marker === "`" && tok.quotePrefix === "" && tok.length >= 3) {
        if (!sawBodyLine) return false;
        for (let m = k + 1; m < lines.length; m++) {
          const nextBody = stripOuterQuote(lines[m].raw, outerDepth);
          if (nextBody === null) return false;
          if (!nextBody.trim()) continue;
          const nextTok = parseFenceLine(nextBody, 3);
          return Boolean(
            nextTok &&
            nextTok.bare &&
            nextTok.marker === "`" &&
            nextTok.quotePrefix === "" &&
            nextTok.length >= 3,
          );
        }
        return false;
      }
      if (body.trim()) sawBodyLine = true;
    }
  }

  return false;
}

function applyEdits(source: string, edits: FenceEdit[]): string {
  if (edits.length === 0) return source;
  let out = "";
  let cursor = 0;
  for (const edit of edits) {
    out += source.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  out += source.slice(cursor);
  return out;
}

// Fast-path check: only inputs containing at least one triple-backtick or
// triple-tilde can contain fenced code blocks.
const HAS_FENCE_CHARS = /```|~~~/;

export function planMarkdown(
  source: string,
  options?: { repairMarkdownFences?: boolean },
): MarkdownPlan {
  if (!HAS_FENCE_CHARS.test(source)) {
    return { text: source, fences: [], unclosedFence: null };
  }

  const repair = options?.repairMarkdownFences ?? true;
  const lines = splitLines(source);
  const edits: FenceEdit[] = [];
  const rawRanges: Array<{
    openLine: number;
    closeLine: number | null;
    stopAt: number;
    marker: "`" | "~";
    length: number;
    language: string;
    repaired: boolean;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    const open = parseFenceLine(lines[i].raw, 3);
    if (!open) {
      i++;
      continue;
    }

    const outerDepth = quoteDepth(open.quotePrefix);
    const eligible =
      repair &&
      open.marker === "`" &&
      open.length === 3 &&
      !open.bare &&
      isMarkdownLanguage(open.language);

    if (!eligible) {
      const frame: FenceFrame = {
        kind: "literal",
        marker: open.marker,
        length: open.length,
        indent: open.indent,
        quotePrefix: open.quotePrefix,
      };
      let closeLine: number | null = null;
      let stopAt = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        const body = stripOuterQuote(lines[j].raw, outerDepth);
        if (body === null) {
          // Blockquote ended without closing the fence.
          stopAt = j;
          break;
        }
        const tok = parseFenceLine(lines[j].raw, 3);
        if (tok && isClosingFor(tok, frame)) {
          closeLine = j;
          break;
        }
      }
      rawRanges.push({
        openLine: i,
        closeLine,
        stopAt,
        marker: open.marker,
        length: open.length,
        language: open.language,
        repaired: false,
      });
      i = closeLine !== null ? closeLine + 1 : stopAt;
      continue;
    }

    // Eligible 3-backtick markdown fence: track nested inner fences.
    const stack: FenceFrame[] = [
      {
        kind: "markdown",
        marker: "`",
        length: 3,
        indent: open.indent,
        quotePrefix: "",
      },
    ];
    let maxInnerBacktickClose = 0;
    let sawLabeledChild = false;
    let closeLine: number | null = null;
    let closeToken: ParsedFence | null = null;

    let firstContentLine = -1;
    for (let k = i + 1; k < lines.length; k++) {
      const body = stripOuterQuote(lines[k].raw, outerDepth);
      if (body === null) break;
      if (body.trim()) {
        firstContentLine = k;
        break;
      }
    }

    let prevWasList = false;
    let stopAt = lines.length;

    for (let j = i + 1; j < lines.length; j++) {
      const body = stripOuterQuote(lines[j].raw, outerDepth);
      if (body === null) {
        stopAt = j;
        break;
      }

      const top = stack[stack.length - 1];
      const maxIndent = stack.length > 1 || prevWasList ? 12 : 3;
      const inner = parseFenceLine(body, maxIndent);
      const bareOuter = isBareOuterCloseCandidate(body);

      if (top.kind === "literal") {
        if (inner && isClosingFor(inner, top)) {
          stack.pop();
          if (bareOuter) {
            maxInnerBacktickClose = Math.max(maxInnerBacktickClose, bareOuter.length);
          }
        } else if (bareOuter) {
          maxInnerBacktickClose = Math.max(maxInnerBacktickClose, bareOuter.length);
        }
        prevWasList = false;
        continue;
      }

      // top.kind === "markdown"
      if (inner && !inner.bare) {
        const childKind =
          inner.marker === "`" && inner.length === 3 && isMarkdownLanguage(inner.language)
            ? "markdown"
            : "literal";
        stack.push({
          kind: childKind,
          marker: inner.marker,
          length: inner.length,
          indent: inner.indent,
          quotePrefix: inner.quotePrefix,
        });
        sawLabeledChild = true;
        if (inner.marker === "`" && inner.quotePrefix === "" && inner.indent <= 3) {
          maxInnerBacktickClose = Math.max(maxInnerBacktickClose, inner.length);
        }
        prevWasList = false;
        continue;
      }

      if (inner && inner.bare) {
        if (stack.length > 1) {
          if (isClosingFor(inner, top)) {
            stack.pop();
            if (bareOuter) {
              maxInnerBacktickClose = Math.max(maxInnerBacktickClose, bareOuter.length);
            }
            prevWasList = false;
            continue;
          }
          // Unmatched bare fence inside nested markdown block.
          if (bareOuter) {
            maxInnerBacktickClose = Math.max(maxInnerBacktickClose, bareOuter.length);
          }
          prevWasList = false;
          continue;
        }

        // stack.length === 1 (outer markdown frame)
        if (bareOuter) {
          if (
            isConfidentUnlabeledChild(
              lines,
              j,
              open,
              outerDepth,
              inner,
              firstContentLine,
              sawLabeledChild,
            )
          ) {
            stack.push({
              kind: "literal",
              marker: inner.marker,
              length: inner.length,
              indent: inner.indent,
              quotePrefix: inner.quotePrefix,
            });
            maxInnerBacktickClose = Math.max(maxInnerBacktickClose, bareOuter.length);
            prevWasList = false;
            continue;
          }
          closeLine = j;
          closeToken = inner;
          break;
        }

        // Bare tilde fence or quoted bare fence inside outer markdown: push as
        // literal so any backticks inside it stay protected.
        if (inner.marker === "~") {
          stack.push({
            kind: "literal",
            marker: "~",
            length: inner.length,
            indent: inner.indent,
            quotePrefix: inner.quotePrefix,
          });
        }
        prevWasList = false;
        continue;
      }

      if (body.trim()) {
        prevWasList = LIST_ITEM_PREFIX.test(body) || (prevWasList && /^ {2,}/.test(body));
      }
    }

    const needsUpgrade = maxInnerBacktickClose >= 3;
    const upgradedWidth = needsUpgrade ? Math.max(4, maxInnerBacktickClose + 1) : open.length;

    if (needsUpgrade) {
      const openMarkerStart = lines[i].start + open.markerStart;
      edits.push({
        start: openMarkerStart,
        end: openMarkerStart + open.length,
        replacement: "`".repeat(upgradedWidth),
      });
      if (closeLine !== null && closeToken !== null) {
        const bodyPrefixLen =
          lines[closeLine].raw.length -
          (stripOuterQuote(lines[closeLine].raw, outerDepth)?.length ?? 0);
        const closeMarkerStart = lines[closeLine].start + bodyPrefixLen + closeToken.markerStart;
        const closeReplacementLen = Math.max(upgradedWidth, closeToken.length);
        edits.push({
          start: closeMarkerStart,
          end: closeMarkerStart + closeToken.length,
          replacement: "`".repeat(closeReplacementLen),
        });
      }
    }

    rawRanges.push({
      openLine: i,
      closeLine,
      stopAt,
      marker: "`",
      length: upgradedWidth,
      language: open.language,
      repaired: needsUpgrade,
    });

    i = closeLine !== null ? closeLine + 1 : stopAt;
  }

  const text = applyEdits(source, edits);
  const finalLines = edits.length === 0 ? lines : splitLines(text);

  const fences: FenceRange[] = rawRanges.map((r) => {
    const start = finalLines[r.openLine].start;
    const bodyStart =
      r.openLine + 1 < finalLines.length ? finalLines[r.openLine + 1].start : text.length;
    const closed = r.closeLine !== null || r.stopAt < finalLines.length;
    const endLineIdx = r.closeLine ?? r.stopAt - 1;
    const bodyEnd =
      r.closeLine !== null
        ? finalLines[r.closeLine].start
        : r.stopAt < finalLines.length
          ? finalLines[r.stopAt - 1].end
          : text.length;
    const end =
      endLineIdx >= r.openLine && endLineIdx < finalLines.length
        ? finalLines[endLineIdx].end
        : text.length;
    return {
      start,
      bodyStart,
      bodyEnd,
      end,
      marker: r.marker,
      length: r.length,
      language: r.language,
      closed,
      repaired: r.repaired,
    };
  });

  const last = fences[fences.length - 1];
  const unclosedFence = last && !last.closed ? last : null;
  return { text, fences, unclosedFence };
}
