import * as fs from "fs";
import * as os from "os";
import type * as http from "http";
import * as path from "path";
import { NotRegularFile, readFileView, resolveFilePath } from "../../repo/files";
import {
  changes,
  fileDiff,
  localChanges,
  NotARepository,
  scopedFileDiff,
  type DiffScope,
} from "../../repo/diff";
import {
  resolveAuthorizedRoots,
  resolveScopedPath,
  type FileRootDescriptor,
  type WorkspaceRootSource,
} from "../../repo/file-roots";
import { indexDirectory } from "../../repo/file-index";
import { VSCodeUnavailable } from "../../repo/vscode";
import { boardRef, findBySuffix, resolveProjectPath } from "../../project/paths";
import { json } from "./response";
import { sendMediaFile } from "./media-response";
import type { MediaPreviewCache } from "../media";

// Where a project's board paths lead: its repository and its notes.
export interface ProjectPaths {
  root: string;
  notesDir: string;
}

const VALID_DIFF_SCOPES = new Set<DiffScope>(["staged", "unstaged", "untracked", "branch"]);

export class Files {
  constructor(
    private mediaCache: MediaPreviewCache,
    // A workspace's folder, for file paths relative to it.
    private cwdOf: (workspaceId: string) => string | undefined,
    // The base branch of the workspace's pull request, if it has one.
    private prBaseOf: (workspaceId: string) => string | null | undefined,
    private projectOf: (projectId: string) => ProjectPaths | undefined,
    private openFile: (file: string, line: number | undefined) => Promise<void>,
    // The notes of the project a workspace belongs to.
    private notesOf: (workspaceId: string) => string | undefined,
    // Authorized checkout sources visible to a workspace (itself + project siblings).
    private rootsOf?: (workspaceId: string) => WorkspaceRootSource[],
  ) {}

  private rootSources(ws: string): WorkspaceRootSource[] {
    if (this.rootsOf) return this.rootsOf(ws);
    const cwd = this.cwdOf(ws);
    return cwd ? [{ workspaceId: ws, cwd, isPrimary: true }] : [];
  }

  private async authorizedRoot(
    ws: string,
    rootId: string | null,
  ): Promise<
    { root: FileRootDescriptor; roots: FileRootDescriptor[] } | { status: number; error: string }
  > {
    const sources = this.rootSources(ws);
    if (sources.length === 0) return { status: 404, error: "Unknown workspace" };
    const { roots, activeRootId } = await resolveAuthorizedRoots(sources);
    const id = rootId || activeRootId;
    const found = id ? roots.find((r) => r.id === id) : undefined;
    if (!found) return { status: 404, error: "Unknown root" };
    return { root: found, roots };
  }

  handleRoots(url: URL, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const sources = this.rootSources(ws);
    if (sources.length === 0) {
      return json(res, 404, { error: "Unknown workspace" });
    }
    resolveAuthorizedRoots(sources).then(
      (body) => {
        res.setHeader("Cache-Control", "no-store");
        json(res, 200, body);
      },
      (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
    );
  }

  handleList(url: URL, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const rootId = url.searchParams.get("root");
    const force = url.searchParams.get("refresh") === "1";
    this.authorizedRoot(ws, rootId).then(
      async (found) => {
        if ("error" in found) return json(res, found.status, { error: found.error });
        const result = await indexDirectory(found.root.path, { force });
        res.setHeader("Cache-Control", "no-store");
        json(res, 200, { rootId: found.root.id, ...result });
      },
      (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
    );
  }

  // File preview: a view (listing, text, or what kind of file it is) as JSON,
  // or the raw bytes for images and downloads. Relative paths are resolved
  // against the workspace directory.
  // With a project instead of a workspace, the path is one its board wrote,
  // and only its notes and repository are read.
  handleFile(req: http.IncomingMessage, url: URL, raw: boolean, res: http.ServerResponse): void {
    const input = url.searchParams.get("path") ?? "";
    const project = url.searchParams.get("project");
    if (project === null) {
      const ws = url.searchParams.get("ws") ?? "";
      const rootId = url.searchParams.get("root");
      if (rootId !== null) {
        this.authorizedRoot(ws, rootId).then(
          async (found) => {
            if ("error" in found) return json(res, found.status, { error: found.error });
            const abs = await resolveScopedPath(found.root.path, input || ".");
            if (!abs) return json(res, 403, { error: "Outside the authorized checkout" });
            this.sendFile(req, url, abs, raw, res, undefined, undefined, found.root.id);
          },
          (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
        );
        return;
      }
      const found = this.workspacePath(ws, input);
      return this.sendFile(req, url, found.abs, raw, res, undefined, found.ref);
    }
    this.projectPath(project, input).then(
      (found) =>
        "status" in found
          ? json(res, found.status, { error: found.error })
          : this.sendFile(req, url, found.abs, raw, res, found.candidates, found.ref),
      (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
    );
  }

  // Sessions of a project write notes/... for its notes, as its board does;
  // a file at that path in the workspace's own folder comes first. A note
  // comes with `ref`, its notes/... path, for the notes/... links in it.
  private workspacePath(ws: string, input: string): { abs: string; ref?: string } {
    const own = resolveFilePath(this.cwdOf(ws) ?? os.homedir(), input || ".");
    const notes = this.notesOf(ws);
    if (!notes) return { abs: own };
    const p = input.trim();
    const abs =
      /^notes(\/|$)/.test(p) && !fs.existsSync(own)
        ? path.resolve(notes, p.slice("notes".length).replace(/^\/+/, "") || ".")
        : own;
    const rel = path.relative(notes, abs);
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return { abs };
    return { abs, ref: rel ? `notes/${rel}` : "notes" };
  }

  // For a project's board: `ref`, the path as it writes it (the one found
  // for a shorthand), and `candidates`, what a path not there may mean.
  private sendFile(
    req: http.IncomingMessage,
    url: URL,
    abs: string,
    raw: boolean,
    res: http.ServerResponse,
    candidates?: string[],
    ref?: string,
    rootId?: string,
  ): void {
    const fail = (e: unknown) => {
      const code = (e as NodeJS.ErrnoException).code;
      const [status, error] =
        e instanceof NotRegularFile
          ? [400, e.message]
          : code === "ENOENT" || code === "ENOTDIR"
            ? [404, "No such file or directory"]
            : code === "ENAMETOOLONG" || code === "ELOOP"
              ? [400, "Not a path that can be opened"]
              : code === "EACCES" || code === "EPERM"
                ? [403, "Permission denied"]
                : [500, e instanceof Error ? e.message : String(e)];
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({ error, path: abs, ...(status === 404 && candidates && { candidates }) }),
      );
    };
    if (raw) {
      sendMediaFile(this.mediaCache, req, url, abs, res, {
        cacheControl: "private, no-cache",
        inlineFilename: true,
        fail,
      });
      return;
    }
    readFileView(abs).then((view) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      const extra: Record<string, string> = {};
      if (ref !== undefined) extra.ref = ref;
      if (rootId !== undefined) extra.rootId = rootId;
      res.end(JSON.stringify(Object.keys(extra).length ? { ...view, ...extra } : view));
    }, fail);
  }

  private async projectPath(
    projectId: string,
    input: string,
  ): Promise<
    { abs: string; ref: string; candidates?: string[] } | { status: number; error: string }
  > {
    const paths = this.projectOf(projectId);
    if (!paths) return { status: 404, error: "No such project" };
    if (input.length > 4096) return { status: 400, error: "Not a path that can be opened" };
    const abs = resolveProjectPath(input || ".", paths.root, paths.notesDir);
    if (!abs) return { status: 403, error: "Outside the project's repository and notes" };
    const ref = (p: string) => boardRef(p, paths.root, paths.notesDir);
    if (fs.existsSync(abs)) return { abs, ref: ref(abs) };
    const found = await findBySuffix(input, paths.root, paths.notesDir);
    if (found.length === 1) return { abs: found[0].abs, ref: found[0].ref };
    return {
      abs,
      ref: ref(abs),
      ...(found.length > 0 && { candidates: found.slice(0, 20).map((f) => f.ref) }),
    };
  }

  // A file of a project's board opened in the user's VS Code. JSON only, so
  // another site's form cannot post it.
  handleOpen(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
      return json(res, 415, { error: "Send JSON" });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= 64 * 1024) chunks.push(c);
    });
    req.on("end", () => {
      if (size > 64 * 1024) return json(res, 413, { error: "Too large" });
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return json(res, 400, { error: "Not JSON" });
      }
      const { project, path: input, line } = (body ?? {}) as Record<string, unknown>;
      if (typeof project !== "string" || typeof input !== "string") {
        return json(res, 400, { error: "Give the project and the path" });
      }
      this.open(project, input, typeof line === "number" && line > 0 ? line : undefined).then(
        ([status, reply]) => json(res, status, reply),
        (e: unknown) => json(res, 500, { error: e instanceof Error ? e.message : String(e) }),
      );
    });
  }

  // Only an existing file: VS Code opens a folder as a new window, and a
  // missing file as an empty editor that saving would create.
  private async open(project: string, input: string, line: number | undefined) {
    const found = await this.projectPath(project, input);
    if ("status" in found) return [found.status, { error: found.error }] as const;
    const stat = await fs.promises.stat(found.abs).catch(() => null);
    if (!stat) return [404, { error: "No such file or directory" }] as const;
    if (!stat.isFile()) return [400, { error: "Not a file" }] as const;
    try {
      await this.openFile(found.abs, line);
      return [200, { opened: found.abs }] as const;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      return [e instanceof VSCodeUnavailable ? 503 : 500, { error }] as const;
    }
  }

  // The changes of the repository holding `dir` (the workspace's folder by
  // default, or an authorized `root`) against its base branch or local
  // index/working tree, or one file's diff.
  handleDiff(url: URL, one: boolean, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const rootId = url.searchParams.get("root");
    const reply = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    };
    const q = (k: string) => url.searchParams.get(k) ?? "";

    const runFor = async (dir: string, usePrBase: boolean) => {
      if (one) {
        const rawScope = url.searchParams.get("scope");
        if (rawScope !== null) {
          if (!VALID_DIFF_SCOPES.has(rawScope as DiffScope)) {
            return reply(400, { error: `Invalid diff scope: ${rawScope}` });
          }
          const body = await scopedFileDiff(
            dir,
            { path: q("path"), ...(q("old") && { oldPath: q("old") }) },
            rawScope as DiffScope,
            q("against"),
          );
          return reply(200, body);
        }
        const body = await fileDiff(
          dir,
          {
            path: q("path"),
            ...(q("old") && { oldPath: q("old") }),
            untracked: q("untracked") === "1",
          },
          q("against"),
        );
        return reply(200, body);
      }

      const mode = url.searchParams.get("mode") || "branch";
      if (mode === "local") {
        return reply(200, await localChanges(dir));
      }
      if (mode === "branch") {
        return reply(200, await changes(dir, usePrBase ? this.prBaseOf(ws) : null));
      }
      return reply(400, { error: `Invalid diff mode: ${mode}` });
    };

    const start = async () => {
      if (rootId !== null) {
        const found = await this.authorizedRoot(ws, rootId);
        if ("error" in found) return reply(found.status, { error: found.error });
        await runFor(found.root.path, found.root.workspaceIds.includes(ws));
        return;
      }
      const cwd = this.cwdOf(ws) ?? os.homedir();
      const dir = resolveFilePath(cwd, url.searchParams.get("dir") || ".");
      await runFor(dir, dir === cwd);
    };

    start().catch((e: unknown) =>
      reply(e instanceof NotARepository ? 404 : 400, {
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}
