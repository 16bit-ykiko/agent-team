import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { saveBody } from "./body";
export async function handleSnapshot(
  baseDir: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const dir = path.join(baseDir, ".agent-team", "debug");
  await fs.promises.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `snapshot-${stamp}.json`);
  const size = await saveBody(req, res, file, 8 * 1024 * 1024);
  if (size === undefined) return;
  const rel = path.relative(baseDir, file);
  console.log(`[debug] snapshot saved ${rel} (${size} bytes)`);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ path: rel }));
}
