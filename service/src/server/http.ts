import type * as http from "http";
import * as path from "path";
import type { Auth } from "./auth";
import type { VoiceConfig } from "../config/config";
import { MediaPreviewCache } from "./media";
import { openInVSCode } from "../repo/vscode";
import type { VoiceContext } from "./voice";
import { Assets } from "./http/assets";
import { Files, type ProjectPaths } from "./http/files";
import { handleSnapshot } from "./http/snapshots";
import { handleTranscribe } from "./http/transcription";
import { handleUpload, serveUpload } from "./http/uploads";
import { writeError } from "./http/response";

export type { ProjectPaths } from "./http/files";

// Everything that is not the WebSocket: login, the app bundle, uploads,
// file previews and layout debug snapshots.
export class HttpHandler {
  private assets: Assets;
  private files: Files;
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
  ) {
    this.mediaCache = mediaCache ?? new MediaPreviewCache();
    this.assets = new Assets(webDir);
    this.files = new Files(this.mediaCache, cwdOf, prBaseOf, projectOf, openFile, notesOf);
  }

  buildId(): string {
    return this.assets.buildId();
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
    const pathname = path.posix.normalize(decodeURIComponent(url.pathname));

    if (this.auth.enabled) {
      if (pathname === "/login") {
        this.auth.handleLogin(req, res);
        return;
      }
      // Install metadata must be fetchable without a session: iOS reads the
      // manifest and icons when adding to the home screen.
      const publicAsset = pathname === "/manifest.webmanifest" || pathname.startsWith("/icons/");
      if (!publicAsset && !this.auth.isAuthenticated(req)) {
        res.statusCode = 302;
        res.setHeader("Location", "login");
        res.end();
        return;
      }
    }

    if (req.method === "POST" && pathname === "/debug/snapshot") {
      await handleSnapshot(this.baseDir, req, res).catch((e: unknown) => writeError(req, res, e));
      return;
    }

    if (
      (req.method === "GET" && (pathname === "/api/file" || pathname === "/api/file/raw")) ||
      (req.method === "HEAD" && pathname === "/api/file/raw")
    ) {
      this.files.handleFile(req, url, pathname === "/api/file/raw", res);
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
    await this.assets.serve(req, res, pathname);
  }
}
