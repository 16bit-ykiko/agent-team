import type { HtmlViewportPreset } from "../documents/documentTypes";

export type HtmlPreviewMode = "static" | "interactive";

export const HTML_VIEWPORT_WIDTHS: Record<HtmlViewportPreset, number | null> = {
  responsive: null,
  mobile: 375,
  tablet: 768,
  desktop: 1280,
};

export const HTML_VIEWPORT_LABELS: Record<HtmlViewportPreset, string> = {
  responsive: "Responsive",
  mobile: "Mobile · 375px",
  tablet: "Tablet · 768px",
  desktop: "Desktop · 1280px",
};

export function detectHtmlFeatures(source: string): {
  hasScripts: boolean;
  hasExternalRefs: boolean;
} {
  return {
    hasScripts: /<script\b|\bon[a-z]{2,20}\s*=|javascript:/i.test(source),
    hasExternalRefs:
      /(?:src|href|poster|action)\s*=\s*["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/)/i.test(
        source,
      ),
  };
}

export function snippetCsp(mode: HtmlPreviewMode): string {
  const scriptSrc = mode === "interactive" ? "'unsafe-inline'" : "'none'";
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

// Wraps or injects a restrictive CSP <meta> right at the start of <head> for
// self-contained HTML snippets rendered inside a sandboxed srcdoc iframe.
export function buildSnippetSrcdoc(source: string, mode: HtmlPreviewMode): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${snippetCsp(mode)}">`;
  const trimmed = source.trim();
  const headOpen = /<head\b[^>]*>/i.exec(trimmed);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return `${trimmed.slice(0, at)}${cspMeta}${trimmed.slice(at)}`;
  }
  const htmlOpen = /<html\b[^>]*>/i.exec(trimmed);
  if (htmlOpen) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${trimmed.slice(0, at)}<head>${cspMeta}</head>${trimmed.slice(at)}`;
  }
  const doctype = /^<!doctype\b[^>]*>/i.exec(trimmed);
  if (doctype) {
    const at = doctype[0].length;
    return `${trimmed.slice(0, at)}<html><head><meta charset="utf-8">${cspMeta}</head><body>${trimmed.slice(at)}</body></html>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${source}</body></html>`;
}

export function sandboxAttrFor(mode: HtmlPreviewMode): string {
  return mode === "interactive" ? "allow-scripts" : "";
}
