import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { copySelectionAsMarkdown, copyText } from "../chat/clipboard";
import { DocumentNavigationContext, MdBlock, type DocumentNavigation } from "../chat/markdown";
import { FileOpenContext, parseFileRef } from "../chat/fileRef";
import { MediaUrlContext } from "../media/mediaUrl";
import {
  DocumentOutlineList,
  DocumentOutlinePopover,
  type DocumentHeading,
} from "./DocumentOutline";
import { extractFrontmatter, FrontmatterCard } from "./Frontmatter";
import { githubSlug } from "./documentLinks";
import type { ReaderTarget } from "./documentTypes";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  );
}

function openAncestorDetails(el: HTMLElement): void {
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    if (cur.tagName === "DETAILS") (cur as HTMLDetailsElement).open = true;
    cur = cur.parentElement;
  }
}

function scrollContainerTo(scroller: HTMLElement, target: HTMLElement): void {
  openAncestorDetails(target);
  const top =
    scroller.scrollTop +
    target.getBoundingClientRect().top -
    scroller.getBoundingClientRect().top -
    18;
  const nextTop = Math.max(0, top);
  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({
      top: nextTop,
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  } else {
    scroller.scrollTop = nextTop;
  }
}

function byIdInside(article: HTMLElement, id: string): HTMLElement | null {
  const el = document.getElementById(id);
  return el && article.contains(el) ? el : null;
}

function findHeadingElement(
  article: HTMLElement,
  prefix: string,
  fragment: string,
): HTMLElement | null {
  const direct = byIdInside(article, fragment) ?? byIdInside(article, `${prefix}-${fragment}`);
  if (direct) return direct;

  const normalized = githubSlug(fragment);
  if (!normalized) return null;
  for (const el of article.querySelectorAll<HTMLElement>("[data-md-slug]")) {
    if (el.getAttribute("data-md-slug") === normalized) return el;
  }
  return null;
}

export function MarkdownDocument({
  path,
  content,
  fragment,
  initialScrollTop = 0,
  outlineOpen,
  onCloseOutline,
  onHeadingsChange,
  onOpenFile,
  onOpenLine,
  resolveMedia,
  onScrollChange,
}: {
  path: string;
  content: string;
  fragment?: string;
  initialScrollTop?: number;
  outlineOpen: boolean;
  onCloseOutline: () => void;
  onHeadingsChange?: (headings: readonly DocumentHeading[]) => void;
  onOpenFile: (target: ReaderTarget) => void;
  onOpenLine: (line: number, endLine?: number) => void;
  resolveMedia: (src: string) => string | null;
  onScrollChange?: (scrollTop: number) => void;
}) {
  const rawId = useId();
  const prefix = useMemo(() => `mdr-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const [headings, setHeadings] = useState<DocumentHeading[]>([]);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);
  const [wide, setWide] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userScrolledRef = useRef(false);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, 2400);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const extracted = useMemo(() => extractFrontmatter(content), [content]);

  // Measure reader width to decide between docked right outline (>= 1080px)
  // and compact popover (< 1080px).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setWide(el.clientWidth >= 1080);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Collect rendered headings after commit (excluding footnote headings).
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const next: DocumentHeading[] = [];
    for (const el of article.querySelectorAll<HTMLElement>(
      "h1[data-md-slug], h2[data-md-slug], h3[data-md-slug], h4[data-md-slug], h5[data-md-slug], h6[data-md-slug]",
    )) {
      if (el.closest(".footnotes")) continue;
      const slug = el.getAttribute("data-md-slug") ?? "";
      const domId = el.id;
      const level = Number(el.tagName.slice(1));
      const clone = el.cloneNode(true) as HTMLElement;
      for (const anchor of clone.querySelectorAll(".md-heading-anchor")) anchor.remove();
      const title = clone.textContent?.trim() ?? "";
      if (slug && domId && title) next.push({ slug, domId, level, title });
    }
    setHeadings(next);
    setActiveSlug(next[0]?.slug ?? null);
    onHeadingsChange?.(next);
  }, [extracted.body, prefix, onHeadingsChange]);

  const scrollToFragment = useCallback(
    (frag: string, notifyMissing = true) => {
      const scroller = scrollerRef.current;
      const article = articleRef.current;
      if (!scroller || !article) return false;
      const target = findHeadingElement(article, prefix, frag);
      if (!target) {
        if (notifyMissing) showNotice(`Section "#${frag}" not found`);
        return false;
      }
      scrollContainerTo(scroller, target);
      const slug = target.getAttribute("data-md-slug");
      if (slug) setActiveSlug(slug);
      return true;
    },
    [prefix, showNotice],
  );

  // Scroll to requested fragment (or restore saved scroll offset) when the
  // document loads or its target fragment changes.
  useEffect(() => {
    userScrolledRef.current = false;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (fragment) {
      const found = scrollToFragment(fragment, true);
      if (!found) return;
      const retry = setTimeout(() => {
        if (!userScrolledRef.current) scrollToFragment(fragment, false);
      }, 220);
      return () => clearTimeout(retry);
    }
    if (initialScrollTop > 0) {
      scroller.scrollTop = initialScrollTop;
    } else {
      scroller.scrollTop = 0;
    }
  }, [path, fragment, initialScrollTop, scrollToFragment]);

  // Track active heading as the reader scrolls (rAF-coalesced).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const article = articleRef.current;
      if (!article) return;
      onScrollChange?.(scroller.scrollTop);
      if (headings.length === 0) return;
      const rootTop = scroller.getBoundingClientRect().top;
      const threshold = rootTop + Math.min(120, scroller.clientHeight * 0.2);
      let current = headings[0].slug;
      for (const h of headings) {
        const el = byIdInside(article, h.domId);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= threshold) current = h.slug;
        else break;
      }
      setActiveSlug((prev) => (prev === current ? prev : current));
    };
    const onScroll = () => {
      userScrolledRef.current = true;
      if (!raf) raf = requestAnimationFrame(updateActive);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [headings, onScrollChange]);

  const fileName = path.split("/").pop() ?? path;

  const docNav = useMemo<DocumentNavigation>(
    () => ({
      onSectionLink: (frag, line, endLine) => {
        if (line) {
          onOpenLine(line, endLine);
          return;
        }
        scrollToFragment(frag, true);
      },
      onFileLink: (target) => onOpenFile(target),
      onCopyHeadingRef: (slug) => {
        scrollToFragment(slug, false);
        const ref = `./${fileName}#${slug}`;
        void copyText(ref).then((ok) => {
          if (ok) showNotice(`Copied ${ref}`);
        });
      },
    }),
    [fileName, onOpenFile, onOpenLine, scrollToFragment, showNotice],
  );

  const openInlineFileRef = useCallback(
    (ref: string) => {
      const parsed = parseFileRef(ref) ?? { path: ref };
      onOpenFile(parsed);
    },
    [onOpenFile],
  );

  const showDockedOutline = outlineOpen && wide && headings.length > 0;
  const showPopoverOutline = outlineOpen && !wide && headings.length > 0;

  return (
    <div className="md-reader-shell">
      {showPopoverOutline && (
        <DocumentOutlinePopover
          headings={headings}
          activeSlug={activeSlug}
          onSelect={(h) => scrollToFragment(h.slug, false)}
          onClose={onCloseOutline}
        />
      )}
      <div className="md-reader" ref={scrollerRef}>
        <div className={`md-reader-layout${showDockedOutline ? " has-docked-outline" : ""}`}>
          <div className="md-reader-inner">
            {extracted.kind !== "none" && <FrontmatterCard frontmatter={extracted} />}
            <article
              ref={articleRef}
              className="file-markdown message-content md-prose md-doc"
              onCopy={copySelectionAsMarkdown}
            >
              <DocumentNavigationContext.Provider value={docNav}>
                <FileOpenContext.Provider value={openInlineFileRef}>
                  <MediaUrlContext.Provider value={resolveMedia}>
                    <MdBlock repairFences={false} headingPrefix={prefix}>
                      {extracted.body}
                    </MdBlock>
                  </MediaUrlContext.Provider>
                </FileOpenContext.Provider>
              </DocumentNavigationContext.Provider>
            </article>
          </div>
          {showDockedOutline && (
            <aside className="md-outline-rail" aria-label="Document outline">
              <DocumentOutlineList
                headings={headings}
                activeSlug={activeSlug}
                onSelect={(h) => scrollToFragment(h.slug, false)}
              />
            </aside>
          )}
        </div>
      </div>
      {notice && (
        <div className="md-reader-toast" role="status" aria-live="polite">
          {notice}
        </div>
      )}
    </div>
  );
}
