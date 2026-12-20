// A reply's markdown source is rewritten before parsing, outside code spans
// and fences, for two things plain GFM gets wrong in agent output.
//
// Math. remark-math runs with single-dollar math off, so a lone $ is always
// text; what agents write is turned into what it parses. $$…$$ and \[…\]
// starting a line become a display block with the $$ fences on lines of
// their own (remark-math reads TeX after an opening fence as meta and drops
// it), \(…\) and a $…$ pair that reads as math become $$…$$ inline math.
// Over real replies most $…$ pairs are not math (shell variables, JSON
// $ref, .debug$S), so a pair without TeX markup must stand apart from
// letters and digits and read like a formula; a pair holding CJK text or
// quotes is never math, unless they are all in the text a command such as
// \text{…} takes ("$7\text{ 个实例}$"). An underscore in that text, an
// error to TeX and KaTeX alike, is escaped ("\text{split_k}").
//
// Bare URLs. GFM ends one only at whitespace or "<", so in Chinese prose
// ("见 https://x.com/a，然后…") the link swallows the rest of the sentence.
// A bare URL ends at the first CJK character, full-width or curly
// punctuation and is written as an explicit <…> autolink, so emphasis
// around it still pairs up. Nothing inside a URL is taken for math.
//
// Every search is bounded or cached: this runs on each streamed frame.

import { planMarkdown, type FenceRange } from "./markdownFences";

const CJK =
  /[\u2014\u2018\u2019\u201C\u201D\u2026\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3100-\u31FF\u3200-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
// \[…\] also escapes brackets in plain text ("\[interrupted\]"): only
// something that reads as TeX is taken for math.
const TEXISH = /[\\^_{}=]/;
const TEX_MARKUP = /[\\^_]/;
const NEVER_MATH = new RegExp(`${CJK.source}|["\`]`);
const TEXT_ARG = /\\(?:text(?:rm|bf|it|tt|sf|normal)?|mbox|mathrm|operatorname)\s*\{[^{}]*\}/g;
const TEXT_MODE_ARG = /\\(?:text(?:rm|bf|it|tt|sf|normal)?|mbox)\s*\{[^{}]*\}/g;
const ALNUM = /[A-Za-z0-9]/;
const URL_START = /^(?:https?:\/\/|www\.)/i;
const URL_END = /[\s<>]/;
const QUICK = /[$\\]|https?:\/\/|www\.|^[ \t>]*(`{3,}|~{3,})[ \t]*math/im;

export interface PreparedSource {
  text: string;
  hasMath: boolean;
}

// Line geometry, computed once per text.
class Lines {
  starts: number[] = [0];
  firstText: number[] = [];
  lastText: number[] = [];
  nextBlank: number[] = [];
  constructor(private md: string) {
    for (let i = 0; i < md.length; i++) if (md[i] === "\n") this.starts.push(i + 1);
    const count = this.starts.length;
    for (let l = 0; l < count; l++) {
      const end = this.end(l);
      let a = this.starts[l];
      while (a < end && /\s/.test(md[a])) a++;
      let b = end - 1;
      while (b >= a && /\s/.test(md[b])) b--;
      this.firstText.push(a);
      this.lastText.push(b);
    }
    let next = count;
    this.nextBlank = new Array<number>(count);
    for (let l = count - 1; l >= 0; l--) {
      this.nextBlank[l] = next;
      if (this.lastText[l] < this.firstText[l]) next = l;
    }
  }
  of(pos: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  end(line: number): number {
    return line + 1 < this.starts.length ? this.starts[line + 1] - 1 : this.md.length;
  }
  // Where the paragraph holding `pos` ends: its next blank line.
  paragraphEnd(pos: number): number {
    const blank = this.nextBlank[this.of(pos)];
    return blank < this.starts.length ? this.starts[blank] : this.md.length;
  }
  // The whitespace before `pos` if nothing else precedes it on its line.
  indentBefore(pos: number): string | null {
    const l = this.of(pos);
    return this.firstText[l] >= pos ? this.md.slice(this.starts[l], pos) : null;
  }
  blankFrom(pos: number): boolean {
    return this.lastText[this.of(pos)] < pos;
  }
}

// Next occurrence of `needle` at or after a position; cached, so increasing
// queries scan the text once.
function finder(md: string, needle: string) {
  let from = Infinity;
  let found = Infinity;
  return (pos: number): number => {
    if (from <= pos && found >= pos) return found;
    from = pos;
    const at = md.indexOf(needle, pos);
    found = at < 0 ? Infinity : at;
    return found;
  };
}

export interface PrepareOptions {
  repairMarkdownFences?: boolean;
  fences?: readonly FenceRange[];
}

export function prepareSource(rawMd: string, options?: PrepareOptions): PreparedSource {
  const plan =
    options?.fences !== undefined
      ? { text: rawMd, fences: options.fences }
      : planMarkdown(rawMd, { repairMarkdownFences: options?.repairMarkdownFences });
  const md = plan.text;
  const fences = plan.fences;
  const hasMathFence = fences.some((f) => /^math$/i.test(f.language));
  if (!QUICK.test(md)) return { text: md, hasMath: hasMathFence };
  const n = md.length;
  const lines = new Lines(md);
  const nextParen = finder(md, "\\)");
  const nextBracket = finder(md, "\\]");
  const nextDouble = finder(md, "$$");
  const runFinders = new Map<number, (pos: number) => number>();
  let out = "";
  let hasMath = hasMathFence;
  let i = 0;
  let fenceIdx = 0;

  const nextFenceStart = (pos: number): number => {
    while (fenceIdx < fences.length && fences[fenceIdx].end <= pos) fenceIdx++;
    return fenceIdx < fences.length ? fences[fenceIdx].start : n;
  };

  const display = (body: string, indent: string) =>
    `$$\n${indent}${textMode(body.trim())}\n${indent}$$`;

  // The closing run of a code span opened by `len` backticks, or -1.
  const codeSpanClose = (from: number, len: number, limit: number): number => {
    let find = runFinders.get(len);
    if (!find) runFinders.set(len, (find = finder(md, "`".repeat(len))));
    for (let s = find(from); s < limit;) {
      let e = s;
      while (md[e] === "`") e++;
      if (md[s - 1] !== "`" && e - s === len) return s;
      s = find(e);
    }
    return -1;
  };

  // A display block opened by $$ at the start of a line: closed by the first
  // $$ that ends a line. One opened by $$ alone on its line may hold blank
  // lines; otherwise it stays in its paragraph and stops at the next line
  // that opens another $$.
  const displayClose = (open: number, bound: number): number => {
    const limit = Math.min(bound, lines.blankFrom(open + 2) ? n : lines.paragraphEnd(open));
    for (let s = nextDouble(open + 2); s < limit; s = nextDouble(s + 2)) {
      if (lines.blankFrom(s + 2)) return s;
      if (lines.indentBefore(s) !== null) return -1;
    }
    return -1;
  };

  while (i < n) {
    while (fenceIdx < fences.length && fences[fenceIdx].end <= i) fenceIdx++;
    const activeFence = fenceIdx < fences.length ? fences[fenceIdx] : null;
    if (activeFence && i >= activeFence.start && i < activeFence.end) {
      out += md.slice(i, activeFence.end);
      i = activeFence.end;
      fenceIdx++;
      continue;
    }

    const fenceBound = nextFenceStart(i);
    const ch = md[i];

    if (ch === "`") {
      let k = i;
      while (md[k] === "`") k++;
      const close = codeSpanClose(k, k - i, Math.min(lines.paragraphEnd(i), fenceBound));
      const upto = close >= 0 ? close + (k - i) : k;
      out += md.slice(i, upto);
      i = upto;
      continue;
    }

    if (ch === "\\") {
      const next = md[i + 1];
      if (next === "(" || next === "[") {
        const end = next === "(" ? nextParen(i + 2) : nextBracket(i + 2);
        const limit = Math.min(
          fenceBound,
          next === "(" ? lines.end(lines.of(i)) : lines.paragraphEnd(i),
        );
        const body = end < limit ? md.slice(i + 2, end) : "";
        if (body.trim() && (next === "(" || TEXISH.test(body))) {
          const after = end + 2;
          const indent = next === "[" ? lines.indentBefore(i) : null;
          if (indent !== null && lines.blankFrom(after)) {
            hasMath = true;
            out += display(body, indent);
            i = after;
            continue;
          }
          if (!body.includes("\n")) {
            hasMath = true;
            out += `$$${textMode(body.trim())}$$`;
            i = after;
            continue;
          }
        }
      }
      out += md.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === "$" && md[i + 1] === "$") {
      const indent = lines.indentBefore(i);
      const close = indent !== null ? displayClose(i, fenceBound) : -1;
      if (close >= 0 && md.slice(i + 2, close).trim()) {
        hasMath = true;
        out += display(md.slice(i + 2, close), indent!);
        i = close + 2;
        continue;
      }
      const end = nextDouble(i + 2);
      const body = end < Math.min(lines.paragraphEnd(i), fenceBound) ? md.slice(i + 2, end) : "";
      if (body.trim() && !neverMath(body)) {
        hasMath = true;
        out += `$$${textMode(body)}$$`;
        i = end + 2;
        continue;
      }
      // Unpaired: escaped, or remark-math would open a block that runs to
      // the end of the message.
      out += "\\$\\$";
      i += 2;
      continue;
    }

    if (ch === "$") {
      const close = inlineClose(md, i);
      if (close >= 0) {
        hasMath = true;
        out += `$$${textMode(md.slice(i + 1, close))}$$`;
        i = close + 1;
        continue;
      }
    }

    if (
      (ch === "h" || ch === "H" || ch === "w" || ch === "W") &&
      !ALNUM.test(md[i - 1] ?? "") &&
      URL_START.test(md.slice(i, i + 8))
    ) {
      // <…> and [text](…) spell out their extent.
      const spelledOut = md[i - 1] === "<" || md.slice(i - 2, i) === "](";
      let j = i;
      while (j < n && !URL_END.test(md[j]) && (spelledOut || !CJK.test(md[j]))) j++;
      if (spelledOut || j >= n || !CJK.test(md[j])) {
        out += md.slice(i, j);
        i = j;
        continue;
      }
      const url = trimTrailing(md.slice(i, j));
      const host = url.replace(URL_START, "");
      if (host && !/^[./]/.test(host)) {
        out += /^www\./i.test(url) ? `[${url}](http://${url})` : `<${url}>`;
        i += url.length;
      } else {
        out += md.slice(i, j);
        i = j;
      }
      continue;
    }

    out += ch;
    i++;
  }
  return { text: out, hasMath };
}

// The closing $ of an inline pair opened at `open`, or -1. The body ends at
// the first unescaped $ on the line; a code span or line end means no pair.
function inlineClose(md: string, open: number): number {
  if (md[open + 1] === undefined || /\s/.test(md[open + 1])) return -1;
  let j = open + 1;
  while (j < md.length && md[j] !== "$" && md[j] !== "\n" && md[j] !== "`") {
    j += md[j] === "\\" ? 2 : 1;
  }
  if (md[j] !== "$" || md[j + 1] === "$" || /\s/.test(md[j - 1])) return -1;
  const body = md.slice(open + 1, j);
  if (neverMath(body)) return -1;
  const before = md[open - 1] ?? "";
  const after = md[j + 1] ?? "";
  // "$x$" quoted is talking about the syntax.
  if ((before === "'" || before === '"') && after === before) return -1;
  // "${name}" is a template placeholder, not TeX.
  if (body[0] === "{" && !body.includes("\\")) return -1;
  if (TEX_MARKUP.test(body)) return j;
  if (ALNUM.test(before) || ALNUM.test(after)) return -1;
  if (/[{}]/.test(body) || /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(body)) return -1;
  return j;
}

function neverMath(body: string): boolean {
  if (!NEVER_MATH.test(body)) return false;
  const rest = body.replace(TEXT_ARG, "");
  return rest === body || NEVER_MATH.test(rest);
}

function textMode(body: string): string {
  if (!body.includes("_")) return body;
  return body.replace(TEXT_MODE_ARG, (arg) => arg.replace(/(?<!\\)_/g, "\\_"));
}

// GFM's trailing-punctuation rule, re-applied after the cut: "a.，" → "a".
function trimTrailing(url: string): string {
  for (;;) {
    const last = url[url.length - 1];
    if (last && "?!.,:;*_~'\"([{".includes(last)) {
      url = url.slice(0, -1);
    } else if (last === ")" && url.split(")").length > url.split("(").length) {
      url = url.slice(0, -1);
    } else {
      return url;
    }
  }
}
