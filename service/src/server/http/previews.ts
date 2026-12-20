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

export interface WorkspaceMatchInfo {
  id: string;
  cwd: string;
  hostId: string;
  archived: boolean;
}

export interface PreviewInfo {
  id: string;
  label: string;
  branch: string;
  buildId: string;
  publishedAt: number;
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
    return [...this.targets].flatMap(([id, { root, label, branch, assets }]) => {
      const release = assets.release();
      if (!release) return [];
      const { buildId, publishedAt } = release;
      return [{ root, info: { id, label, branch, buildId, publishedAt }, assets, release }];
    });
  }
}

export function matchWorkspacesToPreviews(
  targets: ReadonlyArray<{ root: string; info: PreviewInfo }>,
  workspaces: ReadonlyArray<WorkspaceMatchInfo>,
): Map<string, string[]> {
  const matched = new Map<string, string[]>();
  if (targets.length === 0 || workspaces.length === 0) return matched;

  for (const ws of workspaces) {
    if (ws.archived || ws.hostId !== "local" || !ws.cwd) continue;
    let canonicalCwd: string;
    try {
      canonicalCwd = fs.realpathSync.native(ws.cwd);
    } catch {
      continue;
    }
    let bestId: string | null = null;
    let bestLen = -1;
    for (const target of targets) {
      const root = target.root;
      if (canonicalCwd === root || canonicalCwd.startsWith(root + path.sep)) {
        if (root.length > bestLen) {
          bestLen = root.length;
          bestId = target.info.id;
        }
      }
    }
    if (bestId) {
      const list = matched.get(bestId);
      if (list) list.push(ws.id);
      else matched.set(bestId, [ws.id]);
    }
  }
  return matched;
}

export function previewHtml(html: string, label: string, buildId: string) {
  const escaped = label
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
  const safeBuild = buildId.replace(/[^a-zA-Z0-9._-]/g, "");

  // Zero layout overrides: healthy previews inherit 100% production viewport geometry.
  // The rescue overlay stays hidden once the watchdog runs and only reveals on startup
  // failure, 2s boot timeout, fatal post-mount crash, or when JS is disabled.
  const headInject = `<style>
#ui-rescue{position:fixed;top:calc(8px + env(safe-area-inset-top,0px));left:12px;right:12px;z-index:2147483647;max-width:440px;margin:0 auto;display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:#2c313a;border:1px solid #363c47;color:#d7dae0;box-shadow:0 12px 40px rgba(0,0,0,.45);font:13px/1.35 system-ui,-apple-system,sans-serif}
html[data-ui-boot="booting"] #ui-rescue,html[data-ui-boot="ready"] #ui-rescue{display:none}
#ui-rescue .ui-rescue-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
#ui-rescue strong{font-weight:600;color:#d7dae0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ui-rescue span{font-size:12px;color:#9da8ba;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ui-rescue button,#ui-rescue a{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,.1);background:#313946;color:#dde4f1;font:inherit;font-size:12px;font-weight:500;text-decoration:none;cursor:pointer}
#ui-rescue a{color:#a9bcf0}
</style><script>(() => {
const root=document.documentElement;
let state="booting",msg="Preview couldn't start.",probed=false;
if(root.dataset.uiReady==="1"){state="ready";root.dataset.uiBoot="ready";return}
root.dataset.uiBoot="booting";
function sync(){
 const el=document.getElementById("ui-rescue");
 if(!el)return;
 const m=el.querySelector("[data-rescue-msg]");
 if(m)m.textContent=msg;
 const link=el.querySelector("a");
 if(link){
  const ws=new URLSearchParams(location.search).get("ws");
  const dest=new URL("../../",location.href);
  if(ws)dest.searchParams.set("ws",ws);
  link.href=dest.href;
 }
 const btn=el.querySelector("button");
 if(btn)btn.onclick=()=>location.reload();
}
function probe(){
 if(probed||state==="ready")return;
 probed=true;
 if(navigator.onLine===false){msg="Offline.";sync();return}
 fetch("./api/ui",{cache:"no-store",signal:AbortSignal.timeout(8000)}).then(r=>{
  if(state==="ready")return;
  if(r.status===404){msg="Preview removed.";sync()}
  else if(r.status===401){msg="Sign in required.";sync()}
 }).catch(()=>{
  if(state!=="ready"&&navigator.onLine===false){msg="Offline.";sync()}
 });
}
function reveal(nextState,nextMsg){
 if(state==="ready"&&nextState!=="fatal")return;
 state=nextState;msg=nextMsg;
 root.dataset.uiBoot=nextState==="slow"?"slow":"error";
 sync();probe();
}
const timer=setTimeout(()=>{if(state==="booting")reveal("slow","Still starting\\u2026")},2000);
window.addEventListener("ui:ready",()=>{state="ready";clearTimeout(timer);root.dataset.uiBoot="ready"});
window.addEventListener("ui:fatal",()=>{clearTimeout(timer);reveal("fatal","Preview crashed.")});
window.addEventListener("error",e=>{
 if(state==="ready")return;
 if(e instanceof ErrorEvent){clearTimeout(timer);reveal("error","Preview couldn't start.");return}
 const t=e.target;
 if(t&&t.tagName==="SCRIPT"){clearTimeout(timer);reveal("error","Preview couldn't start.")}
},true);
window.addEventListener("unhandledrejection",()=>{
 if(state!=="ready"){clearTimeout(timer);reveal("error","Preview couldn't start.")}
});
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",sync,{once:true});
else sync();
})();</script>`;

  const rescueOverlay = `<aside id="ui-rescue" role="alert" data-build="${safeBuild}"><div class="ui-rescue-copy"><strong data-rescue-msg>Preview couldn't start.</strong><span>${escaped}</span></div><button type="button">Retry</button><a href="../../">Production</a></aside>`;

  let out = html.replace(
    /href="(?:\.\/)?(manifest\.webmanifest|icons\/apple-touch-icon\.png)"/g,
    'href="../../$1"',
  );
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (head) => head + headInject);
    out = out.replace(/<body[^>]*>/i, (body) => body + rescueOverlay);
  } else if (/<body[^>]*>/i.test(out)) {
    out = out.replace(/<body[^>]*>/i, (body) => body + headInject + rescueOverlay);
  } else {
    out = headInject + rescueOverlay + out;
  }
  return out;
}
