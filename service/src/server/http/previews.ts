import { execFile } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { promisify } from "util";
import { Assets } from "./assets";

const git = promisify(execFile);

export function parseUiRoute(pathname: string) {
  const match = /^\/preview(?:\/([^/]*)(\/.*)?)?$/.exec(pathname);
  if (!match) return { pathname, id: null };
  return { pathname: match[2] ?? "", id: match[1] ?? "" };
}

export function localRequest(req: http.IncomingMessage) {
  const peer = req.socket.remoteAddress;
  return (
    (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
    !req.headers.forwarded &&
    !req.headers["x-forwarded-for"] &&
    !req.headers["x-real-ip"]
  );
}

interface Target {
  root: string;
  label: string;
  branch: string;
  assets: Assets;
}

export class Previews {
  private targets = new Map<string, Target>();
  private expires = 0;
  private refreshing?: Promise<void>;

  constructor(
    private anchor = path.resolve(
      __dirname,
      path.basename(__dirname) === "dist" ? ".." : "../../../..",
    ),
  ) {}

  private async discover() {
    const next = new Map<string, Target>();
    const seen = new Set<string>();
    try {
      if (!fs.existsSync(path.join(this.anchor, ".git")))
        throw new Error("Missing application repository");
      const { stdout } = await git(
        "git",
        ["-C", this.anchor, "worktree", "list", "--porcelain", "-z"],
        { timeout: 2000 },
      );
      for (const record of stdout.split("\0\0")) {
        const [line, ...fields] = record.split("\0");
        if (!line.startsWith("worktree ") || fields.some((f) => f.startsWith("prunable"))) continue;
        const root = line.slice(9);
        try {
          if (fs.realpathSync.native(root) !== root) continue;
        } catch {
          continue;
        }
        const id = createHash("sha256").update(root).digest("hex").slice(0, 8);
        if (seen.has(id)) {
          next.delete(id);
          continue;
        }
        seen.add(id);
        const label = path.basename(root);
        const branch =
          fields
            .find((f) => f.startsWith("branch refs/heads/"))
            ?.slice("branch refs/heads/".length) ?? "HEAD";
        const old = this.targets.get(id);
        const assets =
          old?.root === root
            ? old.assets
            : new Assets(path.join(root, "dist", "webview-preview"), (html, build) =>
                previewHtml(html, label, build),
              );
        next.set(id, { root, label, branch, assets });
      }
    } catch {
      next.clear();
    }
    this.targets = next;
    this.expires = Date.now() + 2000;
  }

  async list() {
    if (Date.now() >= this.expires) {
      this.refreshing ??= this.discover().finally(() => {
        this.refreshing = undefined;
      });
      await this.refreshing;
    }
    return [...this.targets].flatMap(([id, { label, branch, assets }]) => {
      const release = assets.release();
      if (!release) return [];
      const { buildId, publishedAt } = release;
      return [{ info: { id, label, branch, buildId, publishedAt }, assets, release }];
    });
  }
}

export function previewHtml(html: string, label: string, buildId: string) {
  const escaped = label.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const bar = `<style>
#ui-preview{position:absolute;top:0;left:0;right:0;z-index:2147483647;display:flex;align-items:center;gap:8px;padding:env(safe-area-inset-top,0px) 12px 0;background:#373040;color:#f5eaff;font:14px system-ui}
#ui-preview strong{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#ui-preview button,#ui-preview a{font:inherit;color:inherit;background:none;border:0;padding:0 8px;line-height:44px;cursor:pointer}
#ui-preview~#root{position:relative;top:44px;height:calc(100% - 44px)}
#ui-preview~.media-lightbox,#ui-preview~#root .board-overlay{top:calc(var(--app-offset,0px) + 44px);height:calc(var(--app-height,100dvh) - 44px)}
#ui-preview~#root .board-page{max-height:100%}
@media(max-width:768px),(max-height:500px){
 #ui-preview~#root :is(.sidebar,.side-panel,.agent-popover-layer){top:calc(var(--app-offset,0px) + 44px);height:calc(var(--app-height,100%) - 44px)}
}
</style><nav id="ui-preview"><strong>◉ ${escaped}</strong><span role="status"></span><button>Reload</button><a href="../../">Exit</a></nav>
<script>(() => {
 const bar=document.getElementById("ui-preview"),status=bar.querySelector("span");
 bar.querySelector("button").onclick=()=>location.reload();
 let busy=false;
 async function poll(){
   if(bar.dataset.managed || busy || document.visibilityState!=="visible")return;
   busy=true;
   try {
     const r=await fetch("./api/ui",{cache:"no-store",signal:AbortSignal.timeout(10000)});
     const text=r.status===404?"Preview removed":r.status===401?"Sign in":(await r.json()).current.buildId==="${buildId}"?"":"Updated";
     if(!bar.dataset.managed)status.textContent=text;
   } catch {} finally {busy=false}
 }
 setInterval(poll,4000);
 document.addEventListener("visibilitychange",poll);
 window.addEventListener("pageshow",poll);
 window.addEventListener("online",poll);
})();</script>`;
  return html
    .replace(
      /href="(?:\.\/)?(manifest\.webmanifest|icons\/apple-touch-icon\.png)"/g,
      'href="../../$1"',
    )
    .replace(/<body[^>]*>/i, (body) => body + bar);
}
