import type { ReaderTarget } from "./documentTypes";

// GitHub-compatible heading slugger supporting ASCII and CJK headings, with
// -1, -2 suffixes for duplicate headings within one document.
export function githubSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text: string) => {
    const base = githubSlug(text) || "section";
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
}

export type ParsedDocumentLink =
  | { kind: "section"; fragment: string; line?: number; endLine?: number }
  | { kind: "file"; target: ReaderTarget }
  | { kind: "external"; href: string };

const LINE_FRAGMENT = /^L?(\d+)(?:-L?(\d+))?$/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseDocumentLink(href: string): ParsedDocumentLink | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^(https?:|mailto:)/i.test(raw)) {
    return { kind: "external", href: raw };
  }

  // Split literal # and ? BEFORE decoding so percent-encoded %23 in filenames
  // is preserved as part of the filename.
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const rawFragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : "";
  const fragment = rawFragment ? safeDecode(rawFragment) : "";

  if (!beforeHash) {
    if (!fragment) return null;
    const lm = LINE_FRAGMENT.exec(fragment);
    if (lm) {
      const line = Number(lm[1]);
      const endLine = lm[2] ? Number(lm[2]) : undefined;
      return {
        kind: "section",
        fragment,
        line,
        ...(endLine && endLine > line && { endLine }),
      };
    }
    return { kind: "section", fragment };
  }

  let filePart = beforeHash.replace(/^file:\/\//i, "").replace(/\?.*$/, "");
  if (!filePart) return null;
  // Reject unknown schemes (e.g. javascript:, data:, tel:), keeping file:12.
  if (/^[a-z][a-z0-9+-]*:(?!\d)/i.test(filePart)) return null;
  filePart = safeDecode(filePart);

  let line: number | undefined;
  let endLine: number | undefined;
  let sectionFragment: string | undefined;

  const lineSuffix = /^(.+?):(\d+)(?:-(\d+))?(?::\d+)?$/.exec(filePart);
  if (lineSuffix) {
    filePart = lineSuffix[1];
    line = Number(lineSuffix[2]) || undefined;
    const end = Number(lineSuffix[3]) || undefined;
    if (end && end > (line ?? 0)) endLine = end;
  }

  if (fragment) {
    const lm = LINE_FRAGMENT.exec(fragment);
    if (lm && !line) {
      line = Number(lm[1]) || undefined;
      const end = lm[2] ? Number(lm[2]) : undefined;
      if (end && end > (line ?? 0)) endLine = end;
    } else if (!lm) {
      sectionFragment = fragment;
    }
  }

  return {
    kind: "file",
    target: {
      path: filePart,
      ...(line && { line }),
      ...(endLine && { endLine }),
      ...(sectionFragment && { fragment: sectionFragment }),
    },
  };
}

export function parentDirOf(filePath: string): string {
  const trimmed = filePath.replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) {
    const cut = trimmed.lastIndexOf("/");
    return cut <= 0 ? "." : trimmed.slice(0, cut);
  }
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

export function resolveRelativePath(dir: string, ref: string): string {
  if (ref.startsWith("/") || ref.startsWith("~")) return ref;
  const absolute = dir.startsWith("/");
  const parts = dir === "." ? [] : dir.split("/").filter(Boolean);
  for (const seg of ref.split("/")) {
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
    } else if (seg && seg !== ".") {
      parts.push(seg);
    }
  }
  if (absolute) return "/" + parts.join("/");
  return parts.join("/") || ".";
}
