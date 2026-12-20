import type * as http from "http";
import * as path from "path";
import type { Auth } from "./auth";
import type { VoiceConfig } from "../config/config";
import { MediaPreviewCache } from "./media";
import { openInVSCode } from "../repo/vscode";
import type { VoiceContext } from "./voice";
import { Assets } from "./http/assets";
import { Files, type ProjectPaths } from "./http/files";
import { HtmlPreviews } from "./http/html-previews";
import { hasUiRequestHeader, isTrustedRequestOrigin } from "./http/request-policy";
import type { WorkspaceRootSource } from "../repo/file-roots";
import { handleSnapshot } from "./http/snapshots";
import { handleTranscribe } from "./http/transcription";
import { handleUpload, serveUpload } from "./http/uploads";
import {
  Previews,
  localRequest,
  matchWorkspacesToPreviews,
  parseUiRoute,
  type WorkspaceMatchInfo,
} from "./http/previews";
import { json, writeError } from "./http/response";

export type { ProjectPaths } from "./http/files";

// Everything that is not the WebSocket: login, the app bundle, uploads,
// file previews and layout debug snapshots.
export class HttpHandler {
  private assets: Assets;
  private files: Files;
  private htmlPreviews: HtmlPreviews;
  private mediaCache: MediaPreviewCache;

  constructor(
    private auth: Auth,
    webDir: string,
    private uploadsDir: string,
    private baseDir: string,
    // A workspace's folder, for file paths relative to it.
    cwdOf: (workspaceId: string) => string | undefined = () => undefined,
    // The base branch of the workspace's pull request, if it has one.
    prBaseOf: (workspaceId: string) => string | null | undefined = () => undefined,
    projectOf: (projectId: string) => ProjectPaths | undefined = () => undefined,
    openFile: (file: string, line: number | undefined) => Promise<void> = openInVSCode,
    // The notes of the project a workspace belongs to.
    notesOf: (workspaceId: string) => string | undefined = () => undefined,
    mediaCache?: MediaPreviewCache,
    private voiceConfigOf: () => VoiceConfig | null = () => null,
    private voiceContextOf: (workspaceId: string) => VoiceContext | undefined = () => undefined,
    private previews = new Previews(),
    private workspacesOf: () => WorkspaceMatchInfo[] = () => [],
    rootsOf?: (workspaceId: string) => WorkspaceRootSource[],
  ) {
    this.mediaCache = mediaCache ?? new MediaPreviewCache();
    this.assets = new Assets(webDir);
    this.files = new Files(this.mediaCache, cwdOf, prBaseOf, projectOf, openFile, notesOf, rootsOf);
    this.htmlPreviews = new HtmlPreviews(cwdOf, projectOf, notesOf);
  }

  buildId(): string {
    return this.assets.buildId();
  }

  private legacy = new Map<string, string>();
  private sockets = new WeakMap<http.IncomingMessage, string>();

  async authorizeSocket(req: http.IncomingMessage) {
    if (!isTrustedRequestOrigin(req)) return false;
    if (!this.auth.isAuthenticated(req)) return false;
    const { id, pathname } = parseUiRoute(
      decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname),
    );
    if (pathname !== "/ws" && pathname !== "/") return false;
    if (id !== null && !this.auth.enabled && !localRequest(req)) return false;
    const target =
      id === null
        ? this.assets
        : (await this.previews.list()).find((t) => t.info.id === id)?.assets;
    if (!target) return false;
    let build = target.buildId();
    if (pathname === "/") {
      const key = id ?? "production";
      build = this.legacy.get(key) ?? build;
      this.legacy.set(key, build);
    }
    this.sockets.set(req, build);
    return true;
  }

  socketBuild(req: http.IncomingMessage) {
    return this.sockets.get(req);
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    void this.route(req, res).catch((e: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      req.resume();
      res.statusCode = 500;
      res.end(String(e));
    });
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Normalised before the auth check: "/icons/..%2findex.html" must not
    // count as a public icon.
    const decoded = decodeURIComponent(url.pathname);
    const full = path.posix.normalize(decoded);
    const { id, pathname } = parseUiRoute(full);
    const redirect = (location: string) => {
      res.writeHead(302, { "Cache-Control": "no-store", Location: location });
      res.end();
    };
    if (
      (decoded.startsWith("/preview/") || id !== null) &&
      (decoded !== full || /%2f/i.test(url.pathname))
    )
      return json(res, 404, { error: "Invalid preview route" });
    // Capability-scoped HTML preview assets are served independently of cookie
    // authority and never fall through to app routes or login redirects.
    const htmlPreviewMatch = /^\/html-preview\/([^/]+)\/(.+)$/.exec(pathname);
    if (htmlPreviewMatch) {
      const rawTail = url.pathname
        .slice(url.pathname.indexOf("/html-preview/") + "/html-preview/".length)
        .replace(/^[^/]+\//, "");
      this.htmlPreviews.handleServe(req, res, htmlPreviewMatch[1], rawTail);
      return;
    }

    if (this.auth.enabled && full === "/login") return this.auth.handleLogin(req, res);
    const publicAsset = full === "/manifest.webmanifest" || full.startsWith("/icons/");
    const ui = pathname === "/api/ui";
    const isProtectedApi =
      pathname.startsWith("/api/") || pathname === "/upload" || pathname === "/debug/snapshot";
    if (isProtectedApi && !isTrustedRequestOrigin(req)) {
      return json(res, 403, { error: "Forbidden origin" });
    }
    if (!publicAsset && !this.auth.isAuthenticated(req)) {
      if (
        ui ||
        (id !== null &&
          pathname !== "/" &&
          pathname !== "" &&
          pathname !== "/index.html" &&
          req.headers["sec-fetch-dest"] !== "document" &&
          !req.headers.accept?.includes("text/html"))
      )
        return json(res, 401, { error: "Unauthorized" });
      return redirect(id === null ? "login" : "../".repeat(full.split("/").length - 2) + "login");
    }
    if ((id !== null || ui) && !this.auth.enabled && !localRequest(req)) {
      if (
        id !== null &&
        (pathname === "/" || pathname === "" || pathname === "/index.html") &&
        (req.headers["sec-fetch-dest"] === "document" || req.headers.accept?.includes("text/html"))
      ) {
        const ws = url.searchParams.get("ws");
        const prodHref =
          (pathname === "" ? "../" : "../../") + (ws ? `?ws=${encodeURIComponent(ws)}` : "");
        res.writeHead(403, {
          "Cache-Control": "private, no-store",
          "Content-Type": "text/html; charset=utf-8",
        });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>Preview unavailable</title><body style="margin:0;padding:24px;background:#282c34;color:#d7dae0;font:14px/1.5 system-ui,sans-serif"><p>UI previews are only available on loopback when authentication is disabled.</p><p><a href="${prodHref}" style="color:#a9bcf0">Return to Production</a></p></body>`,
        );
        return;
      }
      return json(res, 401, { error: "Unauthorized" });
    }
    const targets = id !== null || ui ? await this.previews.list() : [];
    const preview = targets.find((t) => t.info.id === id);
    if (id !== null) {
      if (!preview) {
        if (pathname === "/" || pathname === "/index.html") return redirect("../../" + url.search);
        if (pathname === "") return redirect("../" + url.search);
        return json(res, 404, { error: "Preview removed" });
      }
      if (pathname === "") return redirect(id + "/" + url.search);
    }
    if (req.method === "GET" && ui) {
      const productionBuildId = this.buildId();
      const workspaceMatches = matchWorkspacesToPreviews(targets, this.workspacesOf());
      const enriched = targets.map((t) => ({
        ...t.info,
        workspaceIds: workspaceMatches.get(t.info.id) ?? [],
      }));
      const distinctPreviews = enriched.filter(
        (p) => !productionBuildId || !p.buildId || p.buildId !== productionBuildId,
      );
      const currentInfo = preview
        ? (enriched.find((p) => p.id === preview.info.id) ?? preview.info)
        : { id: "production", buildId: productionBuildId };
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          productionBuildId,
          current: currentInfo,
          previews: distinctPreviews,
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname === "/debug/snapshot") {
      await handleSnapshot(this.baseDir, req, res).catch((e: unknown) => writeError(req, res, e));
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/roots") {
      this.files.handleRoots(url, res);
      return;
    }

    if (req.method === "GET" && pathname === "/api/files/list") {
      this.files.handleList(url, res);
      return;
    }

    if (
      (req.method === "GET" && (pathname === "/api/file" || pathname === "/api/file/raw")) ||
      (req.method === "HEAD" && pathname === "/api/file/raw")
    ) {
      this.files.handleFile(req, url, pathname === "/api/file/raw", res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/html-previews") {
      if (!hasUiRequestHeader(req)) return json(res, 403, { error: "Missing UI header" });
      this.htmlPreviews.handleCreate(req, res);
      return;
    }

    const revokeHtmlMatch =
      req.method === "DELETE" ? /^\/api\/html-previews\/([a-f0-9]{16,64})$/.exec(pathname) : null;
    if (revokeHtmlMatch) {
      if (!hasUiRequestHeader(req)) return json(res, 403, { error: "Missing UI header" });
      this.htmlPreviews.handleRevoke(revokeHtmlMatch[1], res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/open") {
      this.files.handleOpen(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/transcribe") {
      handleTranscribe(this.voiceConfigOf(), this.voiceContextOf, req, url, res);
      return;
    }

    if (req.method === "GET" && (pathname === "/api/diff" || pathname === "/api/diff/file")) {
      this.files.handleDiff(url, pathname === "/api/diff/file", res);
      return;
    }

    if (req.method === "POST" && pathname === "/upload") {
      await handleUpload(this.uploadsDir, req, res).catch((e: unknown) => writeError(req, res, e));
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/uploads/")) {
      return serveUpload(req, res, url, pathname, this.uploadsDir, this.mediaCache);
    }
    if (preview) return preview.assets.serve(req, res, pathname, preview.release);
    await this.assets.serve(req, res, pathname);
  }
}
