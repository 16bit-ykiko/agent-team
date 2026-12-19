import * as crypto from "crypto";
import * as fs from "fs";
import type * as http from "http";
import * as path from "path";

export async function saveBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: string,
  limit: number,
): Promise<number | undefined> {
  const tmp = path.join(path.dirname(file), `.partial-${crypto.randomUUID()}`);
  const handle = await fs.promises.open(tmp, "wx", 0o600);
  let size = 0;
  let published = false;
  try {
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) break;
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (size <= limit && req.complete && !res.destroyed) {
      await fs.promises.rename(tmp, file);
      published = true;
      return size;
    }
  } finally {
    if (!published) await fs.promises.rm(tmp, { force: true });
  }
  if (size > limit) {
    req.resume();
    res.statusCode = 413;
    res.end();
  }
}
