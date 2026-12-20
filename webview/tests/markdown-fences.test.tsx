import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { planMarkdown } from "../src/chat/markdownFences";
import { prepareSource } from "../src/chat/mdSource";
import { MdBlock, StreamingMdBlock } from "../src/chat/markdown";
import { selectionToMarkdown } from "../src/chat/clipboard";

const NESTED_LABELED = [
  "Here is the README:",
  "",
  "```markdown",
  "# Install",
  "",
  "```bash",
  "npm install",
  "```",
  "",
  "Then run:",
  "",
  "```ts",
  "start();",
  "```",
  "```",
  "",
  "Let me know if you want changes.",
].join("\n");

const NESTED_RECURSIVE = [
  "```markdown",
  "# Outer",
  "",
  "```markdown",
  "## Inner",
  "",
  "```js",
  "console.log(1);",
  "```",
  "```",
  "",
  "Tail inside outer.",
  "```",
  "",
  "After outer.",
].join("\n");

const INDENTED_LIST_CHILD = [
  "```md",
  "- Step one:",
  "  ```bash",
  "  echo hi",
  "  ```",
  "- Step two",
  "```",
  "",
  "Done.",
].join("\n");

describe("planMarkdown nested fence recovery", () => {
  it("upgrades outer 3-backtick markdown fence containing labeled inner fences", () => {
    const plan = planMarkdown(NESTED_LABELED);
    expect(plan.fences).toHaveLength(1);
    expect(plan.fences[0]).toMatchObject({
      language: "markdown",
      length: 4,
      closed: true,
      repaired: true,
    });
    expect(plan.text).toContain("````markdown\n# Install");
    expect(plan.text).toContain("````\n\nLet me know if you want changes.");
    // Strictly idempotent.
    expect(planMarkdown(plan.text).text).toBe(plan.text);
  });

  it("handles recursive nested markdown fences and preserves inner body verbatim", () => {
    const plan = planMarkdown(NESTED_RECURSIVE);
    expect(plan.fences).toHaveLength(1);
    expect(plan.fences[0].repaired).toBe(true);
    expect(plan.fences[0].closed).toBe(true);

    const { container } = render(<MdBlock>{NESTED_RECURSIVE}</MdBlock>);
    const card = container.querySelector(".markdown-code-card")!;
    expect(card).not.toBeNull();
    expect(card.getAttribute("data-code-source")).toContain("## Inner");
    expect(card.getAttribute("data-code-source")).toContain("Tail inside outer.");
    expect(container.textContent).toContain("After outer.");
    // Trailing prose must be outside the card.
    const paragraphs = [...container.querySelectorAll(":scope > p")].map((p) => p.textContent);
    expect(paragraphs).toContain("After outer.");
  });

  it("leaves already-valid 4-backtick, tilde, and non-markdown fences untouched", () => {
    const validFour = "````markdown\n```ts\nconst a = 1;\n```\n````\n";
    expect(planMarkdown(validFour).text).toBe(validFour);
    expect(planMarkdown(validFour).fences[0].repaired).toBe(false);

    const validTilde = "~~~markdown\n```ts\nconst a = 1;\n```\n~~~\n";
    expect(planMarkdown(validTilde).text).toBe(validTilde);

    const tsBlock = "```ts\nconst md = '```markdown\\n# hi\\n```';\n```\n";
    expect(planMarkdown(tsBlock).text).toBe(tsBlock);
  });

  it("stays conservative for ambiguous unlabeled fences and does not swallow trailing prose", () => {
    const ambiguous = [
      "```markdown",
      "# Short snippet",
      "```",
      "",
      "Normal explanation paragraph.",
      "",
      "```",
      "plain output",
      "```",
    ].join("\n");
    const plan = planMarkdown(ambiguous);
    expect(plan.fences).toHaveLength(2);
    expect(plan.fences[0].repaired).toBe(false);
    expect(plan.fences[0].language).toBe("markdown");
  });

  it("repairs confident unlabeled child fence when followed by adjacent outer close", () => {
    const confident = ["```markdown", "```", "plain output", "```", "```", "", "After."].join("\n");
    const plan = planMarkdown(confident);
    expect(plan.fences).toHaveLength(1);
    expect(plan.fences[0].repaired).toBe(true);
    expect(plan.fences[0].closed).toBe(true);
  });

  it("protects math and Chinese URLs inside repaired markdown blocks from mdSource rewrites", () => {
    const src = [
      "```markdown",
      "公式 $a + b$ 和链接 https://example.com/a，注意",
      "```ts",
      "const x = 1;",
      "```",
      "```",
    ].join("\n");
    const prepared = prepareSource(src);
    expect(prepared.hasMath).toBe(false);
    expect(prepared.text).toContain("公式 $a + b$ 和链接 https://example.com/a，注意");
    expect(prepared.text).not.toContain("<https://example.com/a>");
  });

  it("matches settled MdBlock across streaming prefixes including every fence character", () => {
    const cutsFor = (text: string): number[] => {
      const cuts = new Set<number>([0, text.length]);
      for (let i = 0; i < text.length; i++) {
        // Always hit every char around backticks and newlines, plus stride 3 elsewhere.
        if (i % 3 === 0 || text[i] === "`" || text[i] === "\n" || text[i - 1] === "`") {
          cuts.add(i);
          cuts.add(i + 1);
        }
      }
      return [...cuts].sort((a, b) => a - b);
    };
    for (const fixture of [NESTED_LABELED, NESTED_RECURSIVE, INDENTED_LIST_CHILD]) {
      for (const cut of cutsFor(fixture)) {
        const prefix = fixture.slice(0, cut);
        expect(renderToStaticMarkup(<StreamingMdBlock>{prefix}</StreamingMdBlock>)).toBe(
          renderToStaticMarkup(<MdBlock>{prefix}</MdBlock>),
        );
      }
    }
  }, 15_000);
});

describe("MarkdownCodeBlock and HtmlCodeBlock cards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders markdown fenced block in Preview mode by default and toggles Source safely", () => {
    const { container, getByRole } = render(<MdBlock>{NESTED_LABELED}</MdBlock>);
    const card = container.querySelector(".markdown-code-card")!;
    expect(card).not.toBeNull();
    const preview = card.querySelector(".md-card-preview")!;
    expect(preview).not.toBeNull();
    expect(preview.querySelector("h1")?.textContent).toBe("Install");
    expect(preview.querySelectorAll("pre").length).toBe(2);
    expect(card.querySelector(":scope > pre")).toBeNull();

    // Copying a rendered code-card via turndown serializes back with safe fence width.
    const copied = selectionToMarkdown(card.outerHTML);
    expect(copied).toContain("````markdown");
    expect(copied).toContain("```bash");

    fireEvent.click(getByRole("button", { name: "Source" }));
    expect(card.querySelector(":scope > pre")).not.toBeNull();
    expect(card.querySelector(".md-card-preview")).toBeNull();

    fireEvent.click(getByRole("button", { name: "Preview" }));
    expect(card.querySelector(".md-card-preview")).not.toBeNull();
  });

  it("limits interactive markdown preview nesting to depth 1", () => {
    const { container } = render(<MdBlock>{NESTED_RECURSIVE}</MdBlock>);
    const innerCard = container.querySelector(".md-card-preview .markdown-code-card")!;
    expect(innerCard).not.toBeNull();
    // Inner markdown card at depth limit falls back to Source with no nested Preview toggle.
    expect(innerCard.querySelector(".code-card-seg")).toBeNull();
    expect(innerCard.querySelector("pre.code-card-source")).not.toBeNull();
  });

  it("renders html fenced block in static sandboxed Preview by default and toggles Source", () => {
    const md = "```html\n<h1>Hello</h1><script>window.x = 1;</script>\n```";
    const { container, getByRole } = render(<MdBlock>{md}</MdBlock>);
    const card = container.querySelector(".html-code-card")!;
    expect(card).not.toBeNull();
    const iframe = card.querySelector("iframe")!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("srcdoc")).toContain("script-src 'none'");

    // No separate banner row inside the card; JS toggle lives directly in the card header.
    expect(card.querySelector(".html-preview-banner")).toBeNull();
    fireEvent.click(getByRole("button", { name: "Run JS" }));
    const activeIframe = card.querySelector("iframe")!;
    expect(activeIframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(activeIframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(activeIframe.getAttribute("srcdoc")).toContain("script-src 'unsafe-inline'");

    fireEvent.click(getByRole("button", { name: "JS On" }));
    expect(card.querySelector("iframe")!.getAttribute("sandbox")).toBe("");

    fireEvent.click(getByRole("button", { name: "Source" }));
    expect(card.querySelector("iframe")).toBeNull();
    expect(card.querySelector("pre.code-card-source")).not.toBeNull();
  });
});
