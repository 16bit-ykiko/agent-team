import { Fragment, memo, useCallback, useContext, useMemo } from "react";
import Markdown from "react-markdown";
import { NestedMarkdownContext } from "./MarkdownCodeBlock";
import { planMarkdown } from "./markdownFences";
import { prepareSource } from "./mdSource";
import {
  IssueRefContext,
  ProsePathContext,
  inlineRemarkPlugins,
  loadMath,
  mdRehypePlugins,
  mdRemarkPlugins,
  prosePaths,
  rehypeScopeFootnotes,
  remarkHeadingSlugs,
  remarkIssueRefs,
  remarkProsePaths,
  useMathPlugins,
  type IssueRefs,
} from "./renderers/markdownPlugins";
import {
  UnclosedFenceContext,
  hasUnclosedFence,
  markdownBlocks,
  partitionMarkdown,
} from "./renderers/markdownBlocks";
import {
  CodeBlock,
  CopyButton,
  DocumentNavigationContext,
  NoLinks,
  inlineComponents,
  mdComponents,
  urlTransform,
  useProsePaths,
  type DocumentNavigation,
} from "./renderers/markdownElements";
import "highlight.js/styles/github-dark.css";

export {
  CodeBlock,
  CopyButton,
  DocumentNavigationContext,
  IssueRefContext,
  NoLinks,
  ProsePathContext,
  hasUnclosedFence,
  loadMath,
  markdownBlocks,
  prosePaths,
  type DocumentNavigation,
  type IssueRefs,
};

// Markdown parsing + highlighting is the hottest path during streaming.
// Memoized so a re-render only re-parses blocks whose text actually changed
// (inline plugin arrays would defeat react-markdown's own memoization).
export const MdBlock = memo(function MdBlock({
  children,
  repairFences = true,
  headingPrefix,
}: {
  children: string;
  repairFences?: boolean;
  headingPrefix?: string;
}) {
  const { text, hasMath } = useMemo(
    () => prepareSource(children, { repairMarkdownFences: repairFences }),
    [children, repairFences],
  );
  const math = useMathPlugins(hasMath);
  const refs = useContext(IssueRefContext);
  const paths = useProsePaths();
  const remark = math?.remark ?? mdRemarkPlugins;
  const rehype = math?.rehype ?? mdRehypePlugins;
  const remarkPlugins = useMemo(
    () =>
      refs || paths || headingPrefix
        ? [
            ...(remark ?? []),
            ...(headingPrefix ? [remarkHeadingSlugs(headingPrefix)] : []),
            ...(refs ? [remarkIssueRefs(refs.pattern)] : []),
            ...(paths ? [remarkProsePaths(paths)] : []),
          ]
        : remark,
    [refs, paths, remark, headingPrefix],
  );
  const rehypePlugins = useMemo(
    () => (headingPrefix ? [...(rehype ?? []), rehypeScopeFootnotes(headingPrefix)] : rehype),
    [rehype, headingPrefix],
  );
  const renderNested = useCallback((src: string) => <MdBlock>{src}</MdBlock>, []);
  return (
    <NestedMarkdownContext.Provider value={renderNested}>
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={mdComponents}
        urlTransform={urlTransform}
      >
        {text}
      </Markdown>
    </NestedMarkdownContext.Provider>
  );
});

// Text written as markdown (a task, an objective's title or goal) shown in
// a row: one paragraph, its code, bold and italics; no blocks or links.
const INLINE_ELEMENTS = ["p", "code", "strong", "em", "del", "br"];
const INLINE_WITH_LINKS = [...INLINE_ELEMENTS, "a"];
// "1. first", "- item", "# 640": text, not a list or a heading.
const BLOCK_START = /^(?:(\d{1,9})([.)])|([-+*>]|#{1,6}))(?=\s|$)/;

export const InlineMd = memo(function InlineMd({ children }: { children: string }) {
  const refs = useContext(IssueRefContext);
  const paths = useProsePaths();
  const remarkPlugins = useMemo(
    () =>
      refs || paths
        ? [
            ...(inlineRemarkPlugins ?? []),
            ...(refs ? [remarkIssueRefs(refs.pattern)] : []),
            ...(paths ? [remarkProsePaths(paths)] : []),
          ]
        : inlineRemarkPlugins,
    [refs, paths],
  );
  return (
    <Markdown
      remarkPlugins={remarkPlugins}
      allowedElements={refs || paths ? INLINE_WITH_LINKS : INLINE_ELEMENTS}
      unwrapDisallowed
      components={inlineComponents}
    >
      {children
        .trim()
        .replace(/\s*\n\s*/g, " ")
        .replace(BLOCK_START, (_, n: string, dot: string, mark: string) =>
          n ? `${n}\\${dot}` : `\\${mark}`,
        )}
    </Markdown>
  );
});

// A streaming reply grows at its end: parsed block by block, the finished
// blocks keep their memoized output and only the last one re-parses per
// frame, instead of the whole reply (quadratic over a long answer).
export function StreamingMdBlock({ children }: { children: string }) {
  const plan = useMemo(() => planMarkdown(children), [children]);
  const blocks = useMemo(() => partitionMarkdown(plan), [plan]);
  const trailingUnclosed = plan.unclosedFence !== null;
  return (
    <>
      {blocks.map((block, i) => {
        const unclosed = i === blocks.length - 1 && trailingUnclosed;
        return (
          <Fragment key={i}>
            {i > 0 && "\n"}
            {unclosed ? (
              <UnclosedFenceContext.Provider value={true}>
                <MdBlock>{block}</MdBlock>
              </UnclosedFenceContext.Provider>
            ) : (
              <MdBlock>{block}</MdBlock>
            )}
          </Fragment>
        );
      })}
    </>
  );
}
