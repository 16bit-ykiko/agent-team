import * as fs from "fs";
import * as path from "path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const backend = `http://127.0.0.1:${process.env.AGENT_TEAM_PORT || 9800}`;
const outDir = "../dist/webview-disposable";

function packageName(id: string): string | null {
  const idx = id.lastIndexOf("node_modules/");
  if (idx === -1) return null;
  const rest = id.slice(idx + "node_modules/".length);
  const parts = rest.split("/");
  return rest.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

const REACT_PKGS = new Set(["react", "react-dom", "scheduler"]);
const HIGHLIGHT_PKGS = new Set(["highlight.js", "lowlight"]);
const MARKDOWN_PKGS = new Set([
  "react-markdown",
  "remark-gfm",
  "remark-cjk-friendly",
  "remark-parse",
  "remark-rehype",
  "unified",
  "turndown",
  "bail",
  "ccount",
  "character-entities",
  "character-entities-html4",
  "character-entities-legacy",
  "character-reference-invalid",
  "comma-separated-tokens",
  "decode-named-character-reference",
  "devlop",
  "escape-string-regexp",
  "estree-util-is-identifier-name",
  "html-url-attributes",
  "inline-style-parser",
  "is-alphabetical",
  "is-alphanumerical",
  "is-decimal",
  "is-hexadecimal",
  "is-plain-obj",
  "longest-streak",
  "markdown-table",
  "property-information",
  "space-separated-tokens",
  "stringify-entities",
  "style-to-js",
  "style-to-object",
  "trim-lines",
  "trough",
  "zwitch",
]);

function manualChunks(id: string): string | undefined {
  if (id.includes("/src/fonts/sarasa-mono-sc/")) return "sarasa-mono-sc";
  const pkg = packageName(id);
  if (!pkg) return undefined;
  if (REACT_PKGS.has(pkg)) return "react-vendor";
  if (HIGHLIGHT_PKGS.has(pkg)) return "highlight-vendor";
  // Keep lazy math (remark-math, rehype-katex, katex, *-math) and mermaid
  // out of eager vendor chunks so they stay on-demand.
  if (pkg.includes("math") || pkg.includes("katex")) return undefined;
  if (
    MARKDOWN_PKGS.has(pkg) ||
    pkg.startsWith("micromark") ||
    pkg.startsWith("mdast-") ||
    pkg.startsWith("hast-") ||
    pkg.startsWith("unist-") ||
    pkg.startsWith("vfile")
  ) {
    return "markdown-vendor";
  }
  return undefined;
}

export default defineConfig({
  plugins: [
    react(),
    (() => {
      let resolvedOutDir = "";
      return {
        // public/replay.jsonl is a local capture for `npm run dev -- ?replay`
        // (real session transcripts); it must never reach the served bundle.
        name: "drop-replay-log",
        apply: "build" as const,
        configResolved(config: { root: string; build: { outDir: string } }) {
          resolvedOutDir = path.resolve(config.root, config.build.outDir);
        },
        closeBundle() {
          fs.rmSync(path.join(resolvedOutDir, "replay.jsonl"), { force: true });
        },
      };
    })(),
  ],
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "^/ws(?:\\?|$)": { target: backend, ws: true },
      "^/api(?:/|$)": backend,
      "^/html-preview/": backend,
      "^/upload(?:\\?|$)": backend,
      "^/uploads/": backend,
      "^/login(?:\\?|$)": backend,
      "^/debug/snapshot(?:\\?|$)": backend,
    },
  },
  // The KaTeX stylesheet and the renderer rehype-katex bundles must be one
  // version: npm installs a copy per dependent.
  resolve: { dedupe: ["katex"] },
  build: {
    outDir,
    emptyOutDir: true,
    // Inlined, the font's small slices would load with the stylesheet
    // whether a page shows their characters or not.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rollupOptions: {
      output: { manualChunks },
    },
  },
});
