import { useState } from "react";

export type FrontmatterValue = string | string[];

export interface FrontmatterField {
  key: string;
  value: FrontmatterValue;
}

export type ExtractedFrontmatter =
  | { kind: "none"; body: string }
  | { kind: "valid"; raw: string; fields: FrontmatterField[]; body: string }
  | { kind: "invalid"; raw: string; body: string };

const MAX_FRONTMATTER_BYTES = 32 * 1024;
const MAX_FRONTMATTER_LINES = 200;
const KEY_VALUE_LINE = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/;

function unquoteScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseInlineList(value: string): string[] | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[++i];
      } else if (ch === quote) {
        quote = null;
        cur += ch;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      items.push(unquoteScalar(cur));
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur.trim()) items.push(unquoteScalar(cur));
  return items;
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function parseYamlMapping(raw: string): FrontmatterField[] | null {
  const lines = raw.split(/\r?\n/);
  const fields: FrontmatterField[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      i++;
      continue;
    }
    if (/^\s/.test(line)) return null;
    const match = KEY_VALUE_LINE.exec(line);
    if (!match) return null;
    const key = match[1];
    const rest = stripInlineComment(match[2]).trim();

    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent = -1;
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (!next.trim()) {
          blockLines.push("");
          i++;
          continue;
        }
        const ind = /^([ ]+)/.exec(next)?.[1].length ?? 0;
        if (ind === 0) break;
        if (baseIndent < 0) baseIndent = ind;
        blockLines.push(next.slice(Math.min(ind, baseIndent)));
        i++;
      }
      const joined = folded
        ? blockLines.join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trimEnd();
      fields.push({ key, value: joined });
      continue;
    }

    if (rest === "") {
      const listItems: string[] = [];
      const nestedLines: string[] = [];
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (!next.trim() || /^\s*#/.test(next)) {
          i++;
          continue;
        }
        if (!/^\s/.test(next)) break;
        const item = /^\s+-\s+(.*)$/.exec(next);
        if (item && nestedLines.length === 0) {
          listItems.push(unquoteScalar(stripInlineComment(item[1])));
        } else {
          nestedLines.push(next.trim());
        }
        i++;
      }
      if (listItems.length > 0 && nestedLines.length === 0) {
        fields.push({ key, value: listItems });
      } else if (nestedLines.length > 0) {
        fields.push({ key, value: nestedLines.join("\n") });
      } else {
        fields.push({ key, value: "" });
      }
      continue;
    }

    const inlineList = parseInlineList(rest);
    if (inlineList !== null) {
      fields.push({ key, value: inlineList });
    } else {
      fields.push({ key, value: unquoteScalar(rest) });
    }
    i++;
  }
  return fields.length > 0 ? fields : null;
}

export function extractFrontmatter(source: string): ExtractedFrontmatter {
  const clean = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const openMatch = /^---[ \t]*\r?\n/.exec(clean);
  if (!openMatch) return { kind: "none", body: source };

  const afterOpen = clean.slice(openMatch[0].length);
  const lines = afterOpen.split("\n");
  const limit = Math.min(lines.length, MAX_FRONTMATTER_LINES + 1);

  let closeLine = -1;
  let bytes = 0;
  for (let i = 0; i < limit; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line === "---" || line === "...") {
      closeLine = i;
      break;
    }
    bytes += line.length + 1;
    if (bytes > MAX_FRONTMATTER_BYTES) return { kind: "none", body: source };
  }
  if (closeLine <= 0) return { kind: "none", body: source };

  const raw = lines
    .slice(0, closeLine)
    .map((l) => l.replace(/\r$/, ""))
    .join("\n");
  const body = lines.slice(closeLine + 1).join("\n");

  // Guard against a real horizontal rule followed by prose/headings.
  const firstNonEmpty = raw.split("\n").find((l) => l.trim() && !/^\s*#/.test(l));
  if (!firstNonEmpty || !KEY_VALUE_LINE.test(firstNonEmpty)) {
    return { kind: "none", body: source };
  }

  const parsed = parseYamlMapping(raw);
  if (parsed) {
    return { kind: "valid", raw, fields: parsed, body };
  }
  return { kind: "invalid", raw, body };
}

export function FrontmatterCard({
  frontmatter,
}: {
  frontmatter: Exclude<ExtractedFrontmatter, { kind: "none" }>;
}) {
  const [open, setOpen] = useState(false);
  const summary =
    frontmatter.kind === "valid"
      ? `Metadata · ${frontmatter.fields.length} ${frontmatter.fields.length === 1 ? "field" : "fields"}`
      : "Metadata · YAML";

  return (
    <div className={`md-frontmatter${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="md-frontmatter-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="md-frontmatter-caret" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span>{summary}</span>
      </button>
      {open &&
        (frontmatter.kind === "valid" ? (
          <dl className="md-frontmatter-grid">
            {frontmatter.fields.map((f) => (
              <div key={f.key} className="md-frontmatter-row">
                <dt className="md-frontmatter-key">{f.key}</dt>
                <dd className="md-frontmatter-val">
                  {Array.isArray(f.value) ? (
                    <span className="md-frontmatter-tags">
                      {f.value.map((item, idx) => (
                        <span key={idx} className="md-frontmatter-tag">
                          {item}
                        </span>
                      ))}
                    </span>
                  ) : (
                    f.value
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <pre className="md-frontmatter-raw">
            <code>{frontmatter.raw}</code>
          </pre>
        ))}
    </div>
  );
}
