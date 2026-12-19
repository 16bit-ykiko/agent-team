/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STYLES_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles.css");

function expandImports(filePath: string, seen = new Set<string>()): string {
  const abs = resolve(filePath);
  if (seen.has(abs)) return "";
  seen.add(abs);
  const dir = dirname(abs);
  const raw = readFileSync(abs, "utf8");
  return raw.replace(
    /^\s*@import\s+(?:url\(\s*)?(["'])(\.{1,2}\/[^"']+)\1\s*\)?\s*;\s*$/gm,
    (_match, _quote: string, rel: string) => expandImports(resolve(dir, rel), seen),
  );
}

let cached: string | null = null;

export function loadStylesCss(): string {
  if (cached === null) cached = expandImports(STYLES_ENTRY);
  return cached;
}
