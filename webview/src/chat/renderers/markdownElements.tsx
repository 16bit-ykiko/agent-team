import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { defaultUrlTransform, type ExtraProps, type Options } from "react-markdown";
import { FileOpenContext, linkFileRef, parseFileRef } from "../fileRef";
import { codeText, copyText } from "../clipboard";
import { isMarkdownLanguage } from "../markdownFences";
import { CodeCard } from "../CodeCard";
import { MarkdownCodeBlock } from "../MarkdownCodeBlock";
import { MermaidBlock } from "../MermaidBlock";
import { HtmlCodeBlock } from "../../media/HtmlCodeBlock";
import { AudioPlayer, ImagePreview, VideoPlayer } from "../../media/MediaView";
import {
  MediaUrlContext,
  isAudioPath,
  isExternalMediaUrl,
  isVideoPath,
} from "../../media/mediaUrl";
import { parseDocumentLink } from "../../documents/documentLinks";
import type { ReaderTarget } from "../../documents/documentTypes";
import { ISSUE_HREF, IssueRefContext, ProsePathContext } from "./markdownPlugins";
import { UnclosedFenceContext } from "./markdownBlocks";

export interface DocumentNavigation {
  onSectionLink: (fragment: string, line?: number, endLine?: number) => void;
  onFileLink: (target: ReaderTarget) => void;
  onCopyHeadingRef?: (slug: string) => void;
}

export const DocumentNavigationContext = createContext<DocumentNavigation | null>(null);

export function CopyButton({ text }: { text: () => string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);
  return (
    <button
      className="copy-btn"
      onClick={() => {
        void copyText(text()).then((ok) => {
          if (!ok || !mountedRef.current) return;
          if (timerRef.current !== null) clearTimeout(timerRef.current);
          setCopied(true);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            setCopied(false);
          }, 1500);
        });
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function hastText(node: { type: string; value?: string; children?: unknown[] }): string {
  if (node.type === "text" && typeof node.value === "string") return node.value;
  if (Array.isArray(node.children)) {
    return node.children
      .map((c) => hastText(c as { type: string; value?: string; children?: unknown[] }))
      .join("");
  }
  return "";
}

function fencedCodeOf(node: ExtraProps["node"]): { lang: string; source: string } | null {
  if (!node || !Array.isArray(node.children)) return null;
  const code = node.children.find(
    (c): c is Extract<typeof c, { type: "element" }> =>
      c.type === "element" && c.tagName === "code",
  );
  if (!code) return null;
  const classes = code.properties?.className;
  const langClass = Array.isArray(classes)
    ? classes.find((c) => /^language-/i.test(String(c)))
    : undefined;
  const lang = langClass ? String(langClass).slice(9) : "";
  return { lang, source: hastText(code).replace(/\r?\n$/, "") };
}

export function CodeBlock({ children, node, ...rest }: ComponentProps<"pre"> & ExtraProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const unclosedFence = useContext(UnclosedFenceContext);
  const fenced = fencedCodeOf(node);
  if (fenced) {
    const lower = fenced.lang.toLowerCase();
    if (lower === "mermaid") {
      return <MermaidBlock code={fenced.source} streaming={unclosedFence} />;
    }
    if (isMarkdownLanguage(lower)) {
      return (
        <MarkdownCodeBlock lang={fenced.lang} source={fenced.source} preProps={rest}>
          {children}
        </MarkdownCodeBlock>
      );
    }
    if (lower === "html" || lower === "htm") {
      return (
        <HtmlCodeBlock
          lang={fenced.lang}
          source={fenced.source}
          streaming={unclosedFence}
          preProps={rest}
        >
          {children}
        </HtmlCodeBlock>
      );
    }
    return (
      <CodeCard
        label={lower || "text"}
        lang={fenced.lang}
        source={fenced.source}
        className="code-block"
      >
        <pre {...rest}>{children}</pre>
      </CodeCard>
    );
  }
  const readText = () => {
    const code = preRef.current?.querySelector("code");
    return code ? codeText(code) : (preRef.current?.textContent?.replace(/\r?\n$/, "") ?? "");
  };
  return (
    <CodeCard label="text" lang="" getText={readText} className="code-block">
      <pre {...rest} ref={preRef}>
        {children}
      </pre>
    </CodeCard>
  );
}

function MdImage({ src, alt, node: _node }: ComponentProps<"img"> & ExtraProps) {
  const resolveMedia = useContext(MediaUrlContext);
  if (!src) return null;
  const resolved = isExternalMediaUrl(src) ? src : (resolveMedia?.(src) ?? src);
  if (isVideoPath(src)) {
    return <VideoPlayer src={resolved} name={alt || src} compact />;
  }
  if (isAudioPath(src)) {
    return <AudioPlayer src={resolved} name={alt || src} />;
  }
  return (
    <ImagePreview
      rawUrl={resolved}
      alt={alt ?? ""}
      path={src}
      previewWidth={960}
      className="md-image"
    />
  );
}

function ScrollTable({ node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div className="table-scroll-wrapper">
      <table {...props} />
    </div>
  );
}

// Inside a link, code is part of the link's text, not a reference of its own.
const InLink = createContext(false);

// Which paths in prose link, where the board turns them on and has a viewer.
export function useProsePaths(): ((path: string) => boolean) | null {
  const openFile = useContext(FileOpenContext);
  const accept = useContext(ProsePathContext);
  return openFile ? accept : null;
}

// Whether a file reference may link here: anywhere a viewer opens files,
// except paths the board cannot open.
function useOpenable(): ((ref: string) => boolean) | null {
  const openFile = useContext(FileOpenContext);
  const accept = useContext(ProsePathContext);
  return useMemo(
    () => openFile && ((ref: string) => !accept || accept(parseFileRef(ref)?.path ?? ref)),
    [openFile, accept],
  );
}

// Inside a button: no link of its own (an issue, a file).
export function NoLinks({ children }: { children: ReactNode }) {
  return (
    <IssueRefContext.Provider value={null}>
      <ProsePathContext.Provider value={null}>
        <FileOpenContext.Provider value={null}>{children}</FileOpenContext.Provider>
      </ProsePathContext.Provider>
    </IssueRefContext.Provider>
  );
}

// The issue an href links to, if it is one. Text can spell one out by
// hand, badly escaped too.
function issueOf(href: string | undefined): string | null {
  if (!href?.startsWith(ISSUE_HREF)) return null;
  try {
    return decodeURIComponent(href.slice(ISSUE_HREF.length));
  } catch {
    return null;
  }
}

function IssueLink({ id, children }: { id: string; children: ReactNode }) {
  const refs = useContext(IssueRefContext);
  return (
    <button
      type="button"
      className="issue-ref"
      title={`Issue ${id}`}
      onClick={() => refs?.open(id)}
    >
      {children}
    </button>
  );
}

function FileRefCode({
  target,
  title,
  className,
  children,
}: {
  target: string;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  const openFile = useContext(FileOpenContext)!;
  // A drag selecting the path to copy it ends in a click on it; a click,
  // on a selected path too, does not move.
  const pressedAt = useRef<{ x: number; y: number } | null>(null);
  return (
    <code
      className={className ? `${className} file-ref` : "file-ref"}
      title={title}
      role="button"
      tabIndex={0}
      onMouseDown={(e) => {
        pressedAt.current = { x: e.clientX, y: e.clientY };
      }}
      onClick={(e) => {
        const from = pressedAt.current;
        const dragged = !!from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 3;
        if (dragged && !(window.getSelection()?.isCollapsed ?? true)) return;
        openFile(target);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        openFile(target);
      }}
    >
      {children}
    </code>
  );
}

// A link must never navigate the app itself: a home-screen app has no back
// button, and agents link local paths ([a.cpp:514](/home/...)) that the
// server answers with "Not found". Web links open a new tab; the rest show
// as code with the target on hover, and open in the file viewer.
function Link({ href, children, node: _node, ...rest }: ComponentProps<"a"> & ExtraProps) {
  const openable = useOpenable();
  const docNav = useContext(DocumentNavigationContext);
  const issue = useContext(IssueRefContext) ? issueOf(href) : null;
  if (issue) return <IssueLink id={issue}>{children}</IssueLink>;
  if (href && /^(https?:|mailto:)/i.test(href)) {
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        <InLink.Provider value={true}>{children}</InLink.Provider>
      </a>
    );
  }
  if (docNav && href) {
    const parsed = parseDocumentLink(href);
    if (parsed?.kind === "section") {
      return (
        <a
          {...rest}
          href={href}
          className={rest.className ? `${rest.className} md-section-link` : "md-section-link"}
          onClick={(e) => {
            e.preventDefault();
            docNav.onSectionLink(parsed.fragment, parsed.line, parsed.endLine);
          }}
        >
          <InLink.Provider value={true}>{children}</InLink.Provider>
        </a>
      );
    }
    if (parsed?.kind === "file" && (!openable || openable(parsed.target.path))) {
      return (
        <a
          {...rest}
          href={href}
          className={
            rest.className ? `${rest.className} md-file-link file-ref` : "md-file-link file-ref"
          }
          title={
            parsed.target.fragment
              ? `${parsed.target.path}#${parsed.target.fragment}`
              : parsed.target.path
          }
          onClick={(e) => {
            e.preventDefault();
            docNav.onFileLink(parsed.target);
          }}
        >
          <InLink.Provider value={true}>{children}</InLink.Provider>
        </a>
      );
    }
  }
  const target = href ? linkFileRef(href) : null;
  return (
    <InLink.Provider value={true}>
      {openable && target && openable(target) ? (
        <FileRefCode target={target} title={target}>
          {children}
        </FileRefCode>
      ) : (
        <code title={href}>{children}</code>
      )}
    </InLink.Provider>
  );
}

function makeHeading(Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function MdHeading({
    children,
    node: _node,
    ...rest
  }: ComponentProps<typeof Tag> & ExtraProps & { "data-md-slug"?: string }) {
    const docNav = useContext(DocumentNavigationContext);
    const slug = rest["data-md-slug"];
    if (!slug || !docNav?.onCopyHeadingRef) {
      return <Tag {...rest}>{children}</Tag>;
    }
    return (
      <div className={`md-heading-wrap md-heading-${Tag}`}>
        <Tag {...rest}>{children}</Tag>
        <button
          type="button"
          className="md-heading-anchor"
          aria-label="Copy link to section"
          title="Copy section link"
          onClick={(e) => {
            e.preventDefault();
            docNav.onCopyHeadingRef?.(slug);
          }}
        >
          #
        </button>
      </div>
    );
  };
}

// Inline code naming a file ("src/a.ts:12", "/tmp/report.md") opens it.
function InlineCode({ children, node: _node, ...rest }: ComponentProps<"code"> & ExtraProps) {
  const openable = useOpenable();
  const inLink = useContext(InLink);
  const text = typeof children === "string" ? children : null;
  if (
    openable &&
    !inLink &&
    text &&
    !text.includes("\n") &&
    !rest.className &&
    parseFileRef(text) &&
    openable(text)
  ) {
    return <FileRefCode target={text}>{children}</FileRefCode>;
  }
  return <code {...rest}>{children}</code>;
}

// react-markdown blanks hrefs with a scheme it does not know, and "a.ts:12"
// reads as one; Link decides what a local target is.
export function urlTransform(url: string): string {
  if (url.startsWith("#")) return url;
  return /^file:\/\//i.test(url) || linkFileRef(url) ? url : defaultUrlTransform(url);
}

export const mdComponents = {
  pre: CodeBlock,
  table: ScrollTable,
  a: Link,
  code: InlineCode,
  img: MdImage,
  h1: makeHeading("h1"),
  h2: makeHeading("h2"),
  h3: makeHeading("h3"),
  h4: makeHeading("h4"),
  h5: makeHeading("h5"),
  h6: makeHeading("h6"),
};

// Only what the board's plugins link gets here (see InlineMd): an issue, a
// file; any other link is text.
function InlineLink({ href, children }: ComponentProps<"a">) {
  const openable = useOpenable();
  const issue = issueOf(href);
  if (issue) return <IssueLink id={issue}>{children}</IssueLink>;
  const target = openable && href ? linkFileRef(href) : null;
  return (
    <InLink.Provider value={true}>
      {target && openable?.(target) ? (
        <FileRefCode target={target}>{children}</FileRefCode>
      ) : (
        children
      )}
    </InLink.Provider>
  );
}

// Code naming a file opens it where the board links paths.
function InlineCodeText({ children }: { children?: ReactNode }) {
  const paths = useProsePaths();
  const openable = useOpenable();
  const inLink = useContext(InLink);
  const text = typeof children === "string" ? children : null;
  return paths && openable && !inLink && text && parseFileRef(text) && openable(text) ? (
    <FileRefCode target={text} className="inline-code">
      {children}
    </FileRefCode>
  ) : (
    <code className="inline-code">{children}</code>
  );
}

export const inlineComponents: Options["components"] = {
  p: ({ children }) => <>{children}</>,
  // One line: the line end that follows a break is space enough.
  br: () => null,
  code: ({ children }) => <InlineCodeText>{children}</InlineCodeText>,
  a: ({ href, children }) => <InlineLink href={href}>{children}</InlineLink>,
};
