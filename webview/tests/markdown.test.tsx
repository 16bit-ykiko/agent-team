import { describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";

const parsed = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock("react-markdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-markdown")>();
  const Counted = (props: ComponentProps<typeof real.default>) => {
    parsed.texts.push(typeof props.children === "string" ? props.children : "");
    return real.default(props);
  };
  return { ...real, default: Counted };
});

import {
  InlineMd,
  MdBlock,
  StreamingMdBlock,
  markdownBlocks,
  loadMath,
} from "../src/chat/markdown";
import { MessageItem } from "../src/chat/messages";
import type { AgentInfo, Message } from "../src/state/useServer";

const agents: AgentInfo[] = [
  { id: "a1", name: "Alice", model: "m", avatar: "🤖", color: "#888", isDefault: true },
];

describe("links in agent markdown", () => {
  it("opens web links in a new tab and never navigates the app itself", () => {
    // Real agent output links local files; in a home-screen app a
    // same-origin href lands on "Not found" with no way back.
    const { container } = render(
      <MdBlock>
        {"See [ASTImporter.cpp:514](/home/u/llvm/ASTImporter.cpp:514) and [PR](https://x.y/pull/1)"}
      </MdBlock>,
    );
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => [a.getAttribute("href"), a.target, a.rel])).toEqual([
      ["https://x.y/pull/1", "_blank", "noopener noreferrer"],
    ]);
    const path = container.querySelector("code")!;
    expect(path.textContent).toBe("ASTImporter.cpp:514");
    expect(path.title).toBe("/home/u/llvm/ASTImporter.cpp:514");
  });
});

// Markdown whose top-level blocks a naive blank-line split would break.
const SAMPLE = [
  "## Plan",
  "Intro paragraph with `code`.",
  "",
  "- tight item",
  "- second",
  "",
  "- loose item after a blank",
  "",
  "  continued inside the item",
  "",
  "1. one",
  "",
  "2. two",
  "",
  "```ts",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "",
  "    indented code",
  "",
  "    more indented code",
  "",
  "> quote",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "~~~",
  "tilde fence",
  "",
  "~~~",
  "Last paragraph.",
].join("\n");

describe("streaming markdown blocks", () => {
  it("splits only where a new top-level block starts", () => {
    // A list item or an indented line may continue what came before.
    expect(markdownBlocks("a\n\nb\n\n- x\n\n- y\n\n  z\n\nc")).toEqual([
      "a\n",
      "b\n\n- x\n\n- y\n\n  z\n",
      "c",
    ]);
    expect(markdownBlocks("```\na\n\nb\n```\n\nc")).toEqual(["```\na\n\nb\n```\n", "c"]);
    // Reference definitions resolve across the whole text, also from a quote.
    expect(markdownBlocks("see [x]\n\n[x]: https://a.b")).toHaveLength(1);
    expect(markdownBlocks("see [x]\n\n> [x]: https://a.b")).toHaveLength(1);
    // HTML blocks that run across blank lines.
    expect(markdownBlocks("a\n\n<pre>\nx\n\ny\n</pre>\n\nb")).toHaveLength(1);
  });

  it("matches one parse around HTML comments and inline triple backticks", () => {
    const same = (text: string) =>
      expect(renderToStaticMarkup(<StreamingMdBlock>{text}</StreamingMdBlock>)).toBe(
        renderToStaticMarkup(<MdBlock>{text}</MdBlock>),
      );
    same("Before.\n\n<!--\nhidden\n\nstill hidden\n-->\n\nAfter.");
    same("```x``` is inline here.\n\nText.\n\n```\ncode 1\n\ncode 2\n```\n\nEnd.");
  });

  it("renders exactly what one parse of the whole text renders, at every length", () => {
    for (let cut = 1; cut <= SAMPLE.length; cut += 7) {
      const text = SAMPLE.slice(0, cut);
      expect(renderToStaticMarkup(<StreamingMdBlock>{text}</StreamingMdBlock>)).toBe(
        renderToStaticMarkup(<MdBlock>{text}</MdBlock>),
      );
    }
  });

  it("re-parses only the last block of a growing reply", () => {
    const msg = (content: string): Message => ({
      id: "m1",
      kind: "agent",
      agentId: "a1",
      content,
      timestamp: 0,
      status: "streaming",
    });
    const head = "First paragraph.\n\n```ts\nconst a = 1;\n```\n\nSecond ";
    const { rerender } = render(<MessageItem msg={msg(head)} agents={agents} />);
    parsed.texts.length = 0;
    rerender(<MessageItem msg={msg(head + "paragraph")} agents={agents} />);
    expect(parsed.texts).toEqual(["Second paragraph"]);
  });
});

describe("code highlighting", () => {
  it("highlights fenced code in a known language", () => {
    const { container } = render(<MdBlock>{"```cpp\nint main() { return 0; }\n```"}</MdBlock>);
    const code = container.querySelector("pre code")!;
    expect(code.classList.contains("hljs")).toBe(true);
    expect(code.querySelector(".hljs-keyword, .hljs-type")).not.toBeNull();
  });

  it("styles an unknown language as code without colouring it", () => {
    const { container } = render(<MdBlock>{"```nosuchlang\nx = 1\n```"}</MdBlock>);
    const code = container.querySelector("pre code")!;
    expect(code.classList.contains("hljs")).toBe(true);
    expect(code.children).toHaveLength(0);
    expect(code.textContent).toBe("x = 1\n");
  });

  it("leaves a block without a language untouched", () => {
    const { container } = render(<MdBlock>{"```\nplain text\n```"}</MdBlock>);
    const code = container.querySelector("pre code")!;
    expect(code.className).toBe("");
    expect(code.textContent).toBe("plain text\n");
  });
});

describe("bare links in Chinese prose", () => {
  const links = (md: string) => {
    const { container } = render(<MdBlock>{md}</MdBlock>);
    return {
      hrefs: [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")),
      text: container.textContent,
    };
  };

  it("ends a bare URL at the first CJK character or full-width punctuation", () => {
    expect(links("见 https://github.com/a/b，然后看").hrefs).toEqual(["https://github.com/a/b"]);
    expect(links("https://x.com/path的说明").hrefs).toEqual(["https://x.com/path"]);
    expect(links("访问https://x.com/a.。好")).toEqual({
      hrefs: ["https://x.com/a"],
      text: "访问https://x.com/a.。好",
    });
    expect(links("www.example.com。下一句").hrefs).toEqual(["http://www.example.com"]);
  });

  it("keeps a bold URL bold", () => {
    const { container } = render(<MdBlock>{"链接：**https://x.com/a**，然后看"}</MdBlock>);
    const link = container.querySelector("strong > a")!;
    expect(link.getAttribute("href")).toBe("https://x.com/a");
    expect(container.textContent).toBe("链接：https://x.com/a，然后看");
  });

  it("links every URL GFM had folded into one", () => {
    expect(links("https://a.com，https://b.com/x。").hrefs).toEqual([
      "https://a.com",
      "https://b.com/x",
    ]);
  });

  it("keeps links whose extent is spelled out", () => {
    const wiki = "https://zh.wikipedia.org/wiki/中文";
    expect(links(`<${wiki}> 和 [中文](${wiki})`).hrefs).toEqual([encodeURI(wiki), encodeURI(wiki)]);
    expect(links("plain https://x.com/a, then").hrefs).toEqual(["https://x.com/a"]);
  });
});

describe("math", () => {
  it("renders inline and display math once KaTeX has loaded", async () => {
    const { container, findAllByText } = render(
      <MdBlock>{"Euler: $e^{i\\pi} + 1 = 0$\n\n$$\n\\int_0^1 x\\,dx\n$$"}</MdBlock>,
    );
    await act(async () => {
      await loadMath();
    });
    await findAllByText((_, el) => el?.classList.contains("katex") ?? false);
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(container.textContent).not.toContain("$");
  });

  it("renders formulas with Chinese in \\text{…}, a slipped underscore there included", async () => {
    await loadMath();
    const { container } = render(
      <MdBlock>
        {[
          "*   原来需要：$\\text{模型数} \\times (8\\text{ Prologue} \\times \\text{split_k} + 14\\text{ Mega})$；",
          "*   **精简后只需要**：**$3\\text{ 个 Prologue} + 4\\text{ 个 Mega} = 7\\text{ 个实例}$**（最多十几个）",
        ].join("\n")}
      </MdBlock>,
    );
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("strong .katex")).not.toBeNull();
    expect(container.textContent).not.toContain("$");
  });

  it("leaves prices and code alone", async () => {
    await loadMath();
    const { container } = render(<MdBlock>{"costs $5 and $10, run `echo $a$`"}</MdBlock>);
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.textContent).toBe("costs $5 and $10, run echo $a$");
  });

  it("renders a ```math fence as display math, not as highlighted code", async () => {
    await loadMath();
    const { container } = render(<MdBlock>{"```math\nE = mc^2\n```"}</MdBlock>);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector(".hljs")).toBeNull();
  });

  it("renders display math with TeX on its $$ lines, and what follows as text", async () => {
    await loadMath();
    const { container } = render(
      <MdBlock>{"$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n\nAfter."}</MdBlock>,
    );
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("After.");
  });

  it("keeps splitting a streaming reply after a display block with TeX on its lines", () => {
    expect(markdownBlocks("$$x = 1 \\\\\ny = 2\n$$\n\nA\n\nB")).toHaveLength(3);
  });

  it("keeps a display block whole while streaming across a blank line", () => {
    expect(markdownBlocks("a\n\n$$\nx\n\ny\n$$\n\nb")).toEqual(["a\n", "$$\nx\n\ny\n$$\n", "b"]);
  });
});

describe("math loading", () => {
  it("retries after a failed load instead of staying raw", async () => {
    vi.resetModules();
    let fail = true;
    vi.doMock("../src/chat/mathPlugins", async (importOriginal) => {
      if (fail) throw new Error("chunk gone");
      return importOriginal();
    });
    const { loadMath: load } = await import("../src/chat/markdown");
    await expect(load()).rejects.toThrow();
    fail = false;
    const plugins = await load();
    expect(Array.isArray(plugins.remark)).toBe(true);
    vi.doUnmock("../src/chat/mathPlugins");
  });
});

describe("markdown in a row", () => {
  it("keeps a line's own marks and brackets as text: no list, heading or tag", () => {
    const html = (text: string) => renderToStaticMarkup(<InlineMd>{text}</InlineMd>);
    expect(html("1. scan `imports`")).toBe('1. scan <code class="inline-code">imports</code>');
    expect(html("- one\n- two")).toBe("- one - two");
    expect(html("# 640 first")).toBe("# 640 first");
    expect(html("std::vector<int> **x**")).toBe("std::vector&lt;int&gt; <strong>x</strong>");
    expect(html("**bold** start")).toBe("<strong>bold</strong> start");
    expect(html("first<br>second")).toBe("first\nsecond");
  });
});

describe("html in agent markdown", () => {
  it("breaks the line at a <br> in a list item, a table cell or a paragraph; other tags stay text", () => {
    const html = (md: string) => render(<MdBlock>{md}</MdBlock>).container.innerHTML;
    expect(html("- first<br>second\n- x<br/>y")).toBe(
      "<ul>\n<li>first<br>\nsecond</li>\n<li>x<br>\ny</li>\n</ul>",
    );
    expect(html("| a |\n|---|\n| one<BR />two |")).toContain("<td>one<br>\ntwo</td>");
    expect(html("line one<br>line two")).toBe("<p>line one<br>\nline two</p>");
    expect(html("a <kbd>Ctrl</kbd>")).toBe("<p>a &lt;kbd&gt;Ctrl&lt;/kbd&gt;</p>");
  });

  it("folds <details><summary> around the markdown between the tags, however they are laid out", () => {
    const html = (md: string) => render(<MdBlock>{md}</MdBlock>).container.innerHTML;
    expect(
      html("Done.\n\n<details><summary>Facts so far</summary>\n\n- **a**: `b`\n- c\n\n</details>"),
    ).toBe(
      "<p>Done.</p>\n<details><summary>Facts so far</summary>" +
        "<ul>\n<li><strong>a</strong>: <code>b</code></li>\n<li>c</li>\n</ul></details>",
    );
    expect(html("<details>\n<summary>Two lines</summary>\n\nbody *x*\n\n</details>\nafter")).toBe(
      "<details><summary>Two lines</summary><p>body <em>x</em></p></details>\n<p>after</p>",
    );
    // One HTML block, no blank line inside: its body stays text.
    expect(html("<details>\n<summary>Tight</summary>\nbody *x*\n</details>")).toBe(
      "<details><summary>Tight</summary><p>body *x*</p></details>",
    );
    expect(html("<details open>\n\nno summary\n\n</details>")).toBe(
      '<details open=""><summary>Details</summary><p>no summary</p></details>',
    );
    // Still streaming: the fold holds everything so far.
    expect(html("<details><summary>S</summary>\n\nfirst")).toBe(
      "<details><summary>S</summary><p>first</p></details>",
    );
    expect(html("a </details> b\n\n</details>")).toBe(
      "<p>a &lt;/details&gt; b</p>\n&lt;/details&gt;",
    );
  });

  it("bolds **…** around quotes, brackets and code in Chinese prose", () => {
    const html = (md: string) => render(<MdBlock>{md}</MdBlock>).container.innerHTML;
    expect(html("状态是**“done”**。")).toBe("<p>状态是<strong>“done”</strong>。</p>");
    expect(html('看**"x"**和**「y」**')).toBe(
      '<p>看<strong>"x"</strong>和<strong>「y」</strong></p>',
    );
    expect(html("说明**`code`**结束")).toBe("<p>说明<strong><code>code</code></strong>结束</p>");
    expect(html("**注意：**后面")).toBe("<p><strong>注意：</strong>后面</p>");
    expect(html("这是*“斜体”*字")).toBe("<p>这是<em>“斜体”</em>字</p>");
  });

  it("takes a fold's tags only where they stand as blocks", () => {
    const html = (md: string) => render(<MdBlock>{md}</MdBlock>).container.innerHTML;
    // In a sentence the tag is text, in a reply and in a board row alike.
    expect(html("use <details> here")).toBe("<p>use &lt;details&gt; here</p>");
    expect(html("<details> is an HTML element.\n\n## Next")).toBe(
      "&lt;details&gt; is an HTML element.\n<h2>Next</h2>",
    );
    expect(render(<InlineMd>{"Render <details> folds"}</InlineMd>).container.textContent).toBe(
      "Render <details> folds",
    );
    // Folds back to back, with no blank line, and on one line.
    const two = render(
      <MdBlock>
        {
          "<details><summary>A</summary>\n\nx\n\n</details>\n<details><summary>B</summary>\n\ny\n\n</details>"
        }
      </MdBlock>,
    ).container;
    expect([...two.querySelectorAll("summary")].map((s) => s.textContent)).toEqual(["A", "B"]);
    expect(two.innerHTML).not.toContain("&lt;");
    expect(
      html("<details><summary>A</summary>a</details><details><summary>B</summary>b</details>"),
    ).toBe(
      "<details><summary>A</summary><p>a</p></details>\n<details><summary>B</summary><p>b</p></details>",
    );
    // A summary written as a block of its own titles the fold.
    expect(html("<details>\n\n<summary>Title</summary>\n\nbody\n\n</details>")).toBe(
      "<details><summary>Title</summary><p>body</p></details>",
    );
  });

  it("keeps a reply with a fold in one block while it streams", () => {
    const text = "intro\n\n<details><summary>S</summary>\n\n- x\n\n</details>\n\nend";
    expect(markdownBlocks(text)).toEqual([text]);
    const { container } = render(<StreamingMdBlock>{text}</StreamingMdBlock>);
    expect(container.querySelector("details ul li")!.textContent).toBe("x");
  });

  it("puts no stray attribute on a table or a code block", () => {
    const { container } = render(<MdBlock>{"| a |\n|---|\n| b |\n\n```\nx\n```"}</MdBlock>);
    expect(container.querySelector("table")!.getAttributeNames()).toEqual([]);
    expect(container.querySelector("pre")!.getAttributeNames()).toEqual([]);
  });
});
