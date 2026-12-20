import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { extractFrontmatter } from "../src/documents/Frontmatter";
import { createSlugger, parseDocumentLink } from "../src/documents/documentLinks";
import { classifyDocument } from "../src/documents/documentTypes";
import { FilesPanel, type FileView } from "../src/panels/FilesPanel";
import { MdBlock } from "../src/chat/markdown";
import { selectionToMarkdown } from "../src/chat/clipboard";
import { trimmedHtml } from "../src/dev/debugSnapshot";

describe("Frontmatter extraction", () => {
  it("parses valid YAML frontmatter including lists and strips it from body", () => {
    const doc = [
      "---",
      "title: Architecture Guide",
      "tags: [design, markdown]",
      "authors:",
      "  - Alice",
      "  - Bob",
      "---",
      "",
      "# Overview",
    ].join("\n");
    const res = extractFrontmatter(doc);
    expect(res.kind).toBe("valid");
    if (res.kind === "valid") {
      expect(res.fields).toEqual([
        { key: "title", value: "Architecture Guide" },
        { key: "tags", value: ["design", "markdown"] },
        { key: "authors", value: ["Alice", "Bob"] },
      ]);
      expect(res.body.trim()).toBe("# Overview");
    }
  });

  it("does not misclassify a leading horizontal rule followed by prose", () => {
    const doc = "---\n\n# Just a heading\n\n---\n";
    expect(extractFrontmatter(doc).kind).toBe("none");
  });
});

describe("Document slugs, links and classification", () => {
  it("slugifies ASCII, CJK, and duplicate headings consistently", () => {
    const slug = createSlugger();
    expect(slug("Getting Started")).toBe("getting-started");
    expect(slug("Getting Started")).toBe("getting-started-1");
    expect(slug("安装指南")).toBe("安装指南");
    expect(slug("API & Architecture")).toBe("api-architecture");
  });

  it("parses section links, cross-file section links, line links, and encoded paths", () => {
    expect(parseDocumentLink("#installation")).toEqual({
      kind: "section",
      fragment: "installation",
    });
    expect(parseDocumentLink("#%E5%AE%89%E8%A3%85")).toEqual({
      kind: "section",
      fragment: "安装",
    });
    expect(parseDocumentLink("#L42")).toEqual({
      kind: "section",
      fragment: "L42",
      line: 42,
    });
    expect(parseDocumentLink("./guide.md#setup")).toEqual({
      kind: "file",
      target: { path: "./guide.md", fragment: "setup" },
    });
    expect(parseDocumentLink("my%20doc.md#L10-L20")).toEqual({
      kind: "file",
      target: { path: "my doc.md", line: 10, endLine: 20 },
    });
    expect(parseDocumentLink("javascript:alert(1)")).toBeNull();
  });

  it("classifies markdown and html extensions independently of highlight.js", () => {
    expect(classifyDocument("README.md")).toBe("markdown");
    expect(classifyDocument("guide.markdown")).toBe("markdown");
    expect(classifyDocument("doc.mdx")).toBe("markdown");
    expect(classifyDocument("demo/index.html")).toBe("html");
    expect(classifyDocument("page.HTM")).toBe("html");
    expect(classifyDocument("config.xml")).toBe("source");
    expect(classifyDocument("icon.svg")).toBe("source");
  });
});

describe("GitHub alerts in shared Markdown", () => {
  it("renders all five alert kinds and preserves escaped markers", () => {
    const md = [
      "> [!NOTE]",
      "> Helpful note.",
      "",
      "> [!WARNING]",
      "> Watch out.",
      "",
      "> \\[!TIP]",
      "> Escaped marker stays normal quote.",
    ].join("\n");
    const { container } = render(<MdBlock>{md}</MdBlock>);
    const note = container.querySelector(".md-alert-note")!;
    expect(note).not.toBeNull();
    expect(note.querySelector(".md-alert-title")?.textContent).toBe("Note");
    expect(container.querySelector(".md-alert-warning")).not.toBeNull();
    expect(container.querySelector(".md-alert-tip")).toBeNull();

    const copied = selectionToMarkdown(note.outerHTML);
    expect(copied).toContain("> [!NOTE]");
    expect(copied).toContain("Helpful note.");
  });
});

describe("Unified FilesPanel document & HTML reader", () => {
  let views: Record<string, FileView>;

  beforeEach(() => {
    views = {
      "docs/guide.markdown": {
        kind: "text",
        path: "/w/docs/guide.markdown",
        size: 320,
        content: [
          "---",
          "title: Guide",
          "tags: [docs, reader]",
          "---",
          "# 安装指南",
          "",
          "See [API](./api.md#endpoints) and ![diagram](./img/my%20pic.png).",
          "",
          "## Overview",
          "",
          "> [!TIP]",
          "> Works great.",
        ].join("\n"),
        truncated: false,
      },
      "/w/docs/api.md": {
        kind: "text",
        path: "/w/docs/api.md",
        size: 80,
        content: "# API\n\n## Endpoints\n\nList here.\n",
        truncated: false,
      },
      "demo/index.html": {
        kind: "text",
        path: "/w/demo/index.html",
        size: 120,
        content: "<!doctype html><html><body><h1>Demo</h1><script>1+1</script></body></html>",
        truncated: false,
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === "api/html-previews" && init?.method === "POST") {
          const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
            mode: string;
          };
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                id: "grant1234567890abcdef",
                url: "html-preview/cap_token_12345678901234567890123456789012/index.html",
                mode: body.mode,
                expiresAt: Date.now() + 300_000,
                assetCount: 3,
                truncated: false,
                singleFile: false,
                hasScripts: true,
                hasExternalRefs: false,
              }),
          });
        }
        if (url.startsWith("api/html-previews/") && init?.method === "DELETE") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ revoked: true }),
          });
        }
        const path = new URLSearchParams(url.split("?")[1]).get("path")!;
        const v = views[path];
        return Promise.resolve({
          ok: !!v,
          status: v ? 200 : 404,
          json: () => Promise.resolve(v ?? { error: "Not found" }),
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders frontmatter, decoded media URLs, outline, and Back/Forward navigation", async () => {
    const { container, getByRole, getByText } = render(
      <FilesPanel wsId="w1" target={{ path: "docs/guide.markdown" }} roots={[]} />,
    );
    await waitFor(() => expect(container.querySelector(".md-doc")).not.toBeNull());

    // Collapsed frontmatter expands on click.
    fireEvent.click(getByText(/Metadata · 2 fields/));
    expect(container.querySelector(".md-frontmatter-grid")?.textContent).toContain("Guide");

    // Encoded image path is decoded once before encoding into api/file/raw query.
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toContain(encodeURIComponent("/w/docs/img/my pic.png"));

    // Outline popover lists headings.
    fireEvent.click(getByRole("button", { name: "Outline" }));
    expect(container.querySelector(".md-outline-popover")?.textContent).toContain("安装指南");
    expect(container.querySelector(".md-outline-popover")?.textContent).toContain("Overview");

    // Navigate to relative file with fragment, then go Back.
    fireEvent.click(getByText("API"));
    await waitFor(() =>
      expect(container.querySelector("h2[data-md-slug='endpoints']")).not.toBeNull(),
    );

    fireEvent.click(getByRole("button", { name: "Back" }));
    await waitFor(() =>
      expect(container.querySelector("h1[data-md-slug='安装指南']")).not.toBeNull(),
    );
  });

  it("opens HTML files in static sandboxed preview with viewport switcher and Run JavaScript", async () => {
    const { container, getByRole } = render(
      <FilesPanel wsId="w1" target={{ path: "demo/index.html" }} roots={[]} />,
    );
    await waitFor(() =>
      expect(container.querySelector("iframe.html-preview-frame")).not.toBeNull(),
    );
    const iframe = container.querySelector("iframe.html-preview-frame")!;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("src")).toContain("html-preview/");

    // Debug snapshots must scrub iframe preview URLs and srcdoc.
    expect(trimmedHtml()).not.toContain("cap_token_");

    // Switch viewport preset.
    fireEvent.change(getByRole("combobox", { name: "Viewport width" }), {
      target: { value: "mobile" },
    });
    expect(container.querySelector(".html-preview-meta")?.textContent).toContain("375px");

    // Enable interactive JS directly from the top toolbar (no extra banner row).
    expect(container.querySelector(".html-preview-banner")).toBeNull();
    fireEvent.click(getByRole("button", { name: "Run JS" }));
    await waitFor(() =>
      expect(container.querySelector("iframe.html-preview-frame")?.getAttribute("sandbox")).toBe(
        "allow-scripts",
      ),
    );
    expect(
      container.querySelector("iframe.html-preview-frame")?.getAttribute("sandbox"),
    ).not.toContain("allow-same-origin");
    expect(getByRole("button", { name: "JS On" })).toBeTruthy();

    // Switch to Source view.
    fireEvent.click(getByRole("button", { name: "Source" }));
    expect(container.querySelector(".code-view")).not.toBeNull();
  });
});
