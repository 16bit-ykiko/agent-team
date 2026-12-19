// Loaded on first use (see MermaidBlock.tsx): mermaid and its layout engines
// are far larger than the rest of the markdown pipeline, and most replies have
// no diagrams.
import mermaid from "mermaid";

let initialized = false;
let renderSeq = 0;
let queue: Promise<unknown> = Promise.resolve();
const MAX_CACHE = 64;
const svgCache = new Map<string, string>();

function ensureInit(): void {
  if (initialized) return;
  initialized = true;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    fontFamily: '"Sarasa Mono SC", "Cascadia Code", Consolas, Menlo, monospace',
    fontSize: 13,
    themeVariables: {
      darkMode: true,
      background: "#21252b",
      primaryColor: "#2c313a",
      primaryTextColor: "#d7dae0",
      primaryBorderColor: "#528bff",
      secondaryColor: "#282c34",
      secondaryTextColor: "#abb2bf",
      secondaryBorderColor: "#363c47",
      tertiaryColor: "#1d1f23",
      tertiaryTextColor: "#abb2bf",
      tertiaryBorderColor: "#363c47",
      lineColor: "#767d8a",
      textColor: "#abb2bf",
      mainBkg: "#2c313a",
      nodeBorder: "#4b5263",
      clusterBkg: "#21252b",
      clusterBorder: "#363c47",
      edgeLabelBackground: "#21252b",
      actorBkg: "#2c313a",
      actorBorder: "#528bff",
      actorTextColor: "#d7dae0",
      actorLineColor: "#767d8a",
      signalColor: "#abb2bf",
      signalTextColor: "#d7dae0",
      noteBkgColor: "#2c313a",
      noteTextColor: "#d7dae0",
      noteBorderColor: "#e5c07b",
      errorBkgColor: "#3a2328",
      errorTextColor: "#e06c75",
    },
  });
}

function putCache(source: string, svg: string): void {
  if (svgCache.has(source)) svgCache.delete(source);
  else if (svgCache.size >= MAX_CACHE) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
  svgCache.set(source, svg);
}

export function cachedMermaidSvg(source: string): string | undefined {
  const hit = svgCache.get(source);
  if (hit !== undefined) {
    svgCache.delete(source);
    svgCache.set(source, hit);
  }
  return hit;
}

export function clearMermaidCache(): void {
  svgCache.clear();
}

export function renderMermaid(source: string): Promise<string> {
  const trimmed = source.trim();
  const hit = cachedMermaidSvg(trimmed);
  if (hit !== undefined) return Promise.resolve(hit);

  // Serialize mermaid.render() calls: mermaid uses shared DOM scratch state
  // that can collide when multiple diagrams render in the same tick.
  const run = async (): Promise<string> => {
    const again = cachedMermaidSvg(trimmed);
    if (again !== undefined) return again;
    ensureInit();
    const id = `mmd-${++renderSeq}`;
    try {
      const { svg } = await mermaid.render(id, trimmed);
      putCache(trimmed, svg);
      return svg;
    } finally {
      document.getElementById(`d${id}`)?.remove();
    }
  };

  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}
