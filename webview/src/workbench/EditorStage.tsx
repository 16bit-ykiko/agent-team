import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "../chat/clipboard";
import type { FileRef } from "../chat/fileRef";
import { languageFor } from "../panels/CodeView";
import { Icon } from "../panels/Icon";
import { FileIcon } from "../panels/FileIcon";
import { AnchoredMenu } from "../shell/AnchoredMenu";
import { DocumentHost, type DocumentViewerOverrides } from "./DocumentHost";
import { EditorTabBar } from "./EditorTabBar";
import {
  EXTERNAL_ROOT_ID,
  fileBasename,
  type CodeQuote,
  type DiffComparison,
  type DocumentViewMode,
  type EditorTab,
  type FileRootDescriptor,
  type WorkbenchLayoutMode,
} from "./model";

export interface EditorStageProps {
  wsId: string;
  tabs: EditorTab[];
  activeTab: EditorTab;
  roots: FileRootDescriptor[];
  rootsApiSupported: boolean;
  isPhone: boolean;
  canSplit: boolean;
  effectiveMode: WorkbenchLayoutMode;
  chatUnread: number;
  activeSessionName: string;
  diffRefreshSeq?: number;
  viewers?: DocumentViewerOverrides;
  onActivateTab: (tabId: string) => void;
  onPinTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onSetTabMode: (tabId: string, mode: DocumentViewMode) => void;
  onSetLayoutMode: (mode: WorkbenchLayoutMode) => void;
  onMobileBack?: () => void;
  onOpenRef: (sourceWsId: string, ref: FileRef) => void;
  onOpenSourceFromDiff: (tab: EditorTab, line?: number) => void;
  onSwitchDiffComparison?: (tab: EditorTab, comparison: DiffComparison) => void;
  onRevealInExplorer: (rootId: string, relPath: string) => void;
  onAsk: (quote: CodeQuote) => void;
}

const COMPARISON_LABEL: Record<DiffComparison, string> = {
  staged: "HEAD → Index",
  unstaged: "Index → Working tree",
  untracked: "Untracked",
  branch: "Branch diff",
};

export function EditorStage({
  wsId,
  tabs,
  activeTab,
  roots,
  rootsApiSupported,
  isPhone,
  canSplit,
  effectiveMode,
  chatUnread,
  activeSessionName,
  diffRefreshSeq,
  viewers,
  onActivateTab,
  onPinTab,
  onCloseTab,
  onCloseOtherTabs,
  onSetTabMode,
  onSetLayoutMode,
  onMobileBack,
  onOpenRef,
  onOpenSourceFromDiff,
  onSwitchDiffComparison,
  onRevealInExplorer,
  onAsk,
}: EditorStageProps) {
  const [resolvedPath, setResolvedPath] = useState<string | null>(null);
  const [resolvedBranchBase, setResolvedBranchBase] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [mobileTabsOpen, setMobileTabsOpen] = useState(false);
  const [compareMenuOpen, setCompareMenuOpen] = useState(false);
  const compareBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setResolvedPath(null);
    setResolvedBranchBase(activeTab.branchBase ?? null);
    setCopiedPath(null);
    setMobileTabsOpen(false);
    setCompareMenuOpen(false);
  }, [activeTab.id, activeTab.branchBase]);

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const tabRoot = roots.find((r) => r.id === activeTab.document.rootId);
  const fullPath =
    resolvedPath ??
    activeTab.document.absPath ??
    (tabRoot ? `${tabRoot.path}/${activeTab.document.path}` : activeTab.document.path);

  const handleCopyPath = useCallback(
    (tab: EditorTab) => {
      const r = roots.find((x) => x.id === tab.document.rootId);
      const text =
        (tab.id === activeTab.id ? resolvedPath : null) ??
        tab.document.absPath ??
        (r ? `${r.path}/${tab.document.path}` : tab.document.path);
      void copyText(text).then((ok) => {
        if (!ok) return;
        if (copyTimer.current) clearTimeout(copyTimer.current);
        setCopiedPath(text);
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null;
          setCopiedPath((cur) => (cur === text ? null : cur));
        }, 1500);
      });
    },
    [activeTab.id, resolvedPath, roots],
  );

  const handleReveal = useCallback(
    (tab: EditorTab) => {
      if (tab.document.external || tab.document.rootId === EXTERNAL_ROOT_ID) return;
      onRevealInExplorer(tab.document.rootId, tab.document.path);
    },
    [onRevealInExplorer],
  );

  const supportsPreviewToggle = activeTab.kind === "markdown" || activeTab.kind === "html";
  const rawUrl = `api/file/raw?ws=${encodeURIComponent(activeTab.document.sourceWsId)}&path=${encodeURIComponent(fullPath)}`;
  const lang = languageFor(fullPath);
  const fileName = fileBasename(activeTab.document.path);
  const dirPart = activeTab.document.path.includes("/")
    ? activeTab.document.path.slice(0, activeTab.document.path.lastIndexOf("/"))
    : "";

  const isExternal =
    !!activeTab.document.external || activeTab.document.rootId === EXTERNAL_ROOT_ID;
  const isCrossWorktree = !!activeTab.document.crossWorktree && !isExternal;

  return (
    <section
      className={`workbench-editor${isPhone ? " workbench-editor-mobile" : ""}`}
      aria-label="Editor"
    >
      {isPhone ? (
        <header className="wb-mobile-header">
          <button
            type="button"
            className="wb-mobile-back"
            aria-label="Back"
            onClick={() => (onMobileBack ? onMobileBack() : onSetLayoutMode("chat"))}
          >
            <Icon name="chevronLeft" />
          </button>
          <div className="wb-mobile-titles">
            <span className="wb-mobile-name">{fileName}</span>
            <span className="wb-mobile-sub">
              {isExternal
                ? "External · Read-only"
                : [tabRoot?.branch, dirPart].filter(Boolean).join(" · ") || tabRoot?.label || ""}
            </span>
          </div>
          {supportsPreviewToggle && (
            <button
              type="button"
              className="fp-btn"
              onClick={() =>
                onSetTabMode(activeTab.id, activeTab.mode === "source" ? "preview" : "source")
              }
            >
              {activeTab.mode === "source" ? "Preview" : "Source"}
            </button>
          )}
          {activeTab.kind === "diff" && (
            <button
              type="button"
              className="fp-btn"
              onClick={() => onOpenSourceFromDiff(activeTab)}
            >
              Open
            </button>
          )}
          <button
            type="button"
            className="wb-mobile-close"
            aria-label={`Close ${fileName}`}
            onClick={() => onCloseTab(activeTab.id)}
          >
            <Icon name="close" />
          </button>
        </header>
      ) : (
        <>
          <EditorTabBar
            tabs={tabs}
            activeTabId={activeTab.id}
            onActivate={onActivateTab}
            onPin={onPinTab}
            onClose={onCloseTab}
            onCloseOthers={onCloseOtherTabs}
            onCopyPath={handleCopyPath}
            onReveal={handleReveal}
          />
          <div className="wb-toolbar">
            <div className="wb-breadcrumb" title={fullPath}>
              {activeTab.document.rootLabel && !isExternal && (
                <span className="wb-crumb-root">{activeTab.document.rootLabel}</span>
              )}
              <span className="wb-crumb-path">
                <bdi>{activeTab.document.path}</bdi>
              </span>
            </div>

            {isExternal && (
              <span className="wb-pill wb-pill-external" title="File outside workspace checkouts">
                External · Read-only
              </span>
            )}
            {isCrossWorktree && (
              <span
                className="wb-pill wb-pill-worktree"
                title={`From worktree ${activeTab.document.rootLabel ?? ""}`}
              >
                {activeTab.document.rootLabel ?? "Other worktree"}
              </span>
            )}
            {activeTab.kind === "diff" &&
              (() => {
                const cmp = activeTab.comparison ?? "branch";
                const branchBase = resolvedBranchBase ?? activeTab.branchBase ?? null;
                const pillLabel =
                  cmp === "branch" && branchBase
                    ? `vs ${branchBase.replace(/^origin\//, "")}`
                    : COMPARISON_LABEL[cmp];
                const pillTitle =
                  cmp === "branch" && branchBase
                    ? `Branch diff against ${branchBase}`
                    : "Switch diff comparison";
                return onSwitchDiffComparison && cmp !== "untracked" ? (
                  <div className="sidebar-menu-anchor">
                    <button
                      ref={compareBtnRef}
                      type="button"
                      className="wb-pill wb-pill-diff wb-pill-btn"
                      aria-haspopup="menu"
                      aria-expanded={compareMenuOpen}
                      title={pillTitle}
                      onClick={() => setCompareMenuOpen((o) => !o)}
                    >
                      <span>{pillLabel}</span>
                      <Icon name="chevronDown" />
                    </button>
                    <AnchoredMenu
                      open={compareMenuOpen}
                      anchorRef={compareBtnRef}
                      align="start"
                      ariaLabel="Diff comparison"
                      onClose={() => setCompareMenuOpen(false)}
                    >
                      {(
                        [
                          ["unstaged", "Unstaged (Index → Working)"],
                          ["staged", "Staged (HEAD → Index)"],
                          ["branch", branchBase ? `Branch diff (vs ${branchBase})` : "Branch diff"],
                        ] as const
                      ).map(([option, label]) => {
                        const checked = cmp === option;
                        return (
                          <button
                            key={option}
                            type="button"
                            role="menuitemradio"
                            aria-checked={checked}
                            className={checked ? "is-checked" : undefined}
                            onClick={() => {
                              setCompareMenuOpen(false);
                              onSwitchDiffComparison(activeTab, option);
                            }}
                          >
                            <span className="sidebar-menu-check">{checked ? "✓" : ""}</span>
                            <span className="sidebar-menu-label">{label}</span>
                          </button>
                        );
                      })}
                    </AnchoredMenu>
                  </div>
                ) : (
                  <span className="wb-pill wb-pill-diff" title={pillTitle}>
                    {pillLabel}
                  </span>
                );
              })()}

            <div className="wb-toolbar-actions">
              {supportsPreviewToggle && (
                <button
                  type="button"
                  className="fp-btn"
                  onClick={() =>
                    onSetTabMode(activeTab.id, activeTab.mode === "source" ? "preview" : "source")
                  }
                >
                  {activeTab.mode === "source" ? "Preview" : "Source"}
                </button>
              )}
              {activeTab.kind === "diff" && (
                <button
                  type="button"
                  className="fp-btn"
                  title="Open source file"
                  onClick={() => onOpenSourceFromDiff(activeTab)}
                >
                  Open File
                </button>
              )}
              <button
                type="button"
                className="fp-btn"
                title="Copy path"
                onClick={() => handleCopyPath(activeTab)}
              >
                {copiedPath === fullPath ? "Copied" : "Copy"}
              </button>
              {activeTab.kind !== "diff" && (
                <a className="fp-btn" href={rawUrl} target="_blank" rel="noopener noreferrer">
                  Raw
                </a>
              )}

              {effectiveMode === "editor" ? (
                <button
                  type="button"
                  className="fp-btn wb-chat-return"
                  title={`Show chat (${activeSessionName})`}
                  onClick={() => onSetLayoutMode(canSplit ? "split" : "chat")}
                >
                  <Icon name="sessions" />
                  <span>Chat</span>
                  {chatUnread > 0 && <span className="wb-chat-unread">{chatUnread}</span>}
                </button>
              ) : (
                <button
                  type="button"
                  className="fp-btn"
                  title="Focus editor (hide chat)"
                  aria-label="Focus editor"
                  onClick={() => onSetLayoutMode("editor")}
                >
                  <Icon name="maximize" />
                </button>
              )}
              {effectiveMode === "split" && (
                <button
                  type="button"
                  className="fp-btn"
                  title="Hide editor (keep tabs open)"
                  aria-label="Hide editor"
                  onClick={() => onSetLayoutMode("chat")}
                >
                  <Icon name="close" />
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {isPhone && mobileTabsOpen && (
        <div className="wb-mobile-tabs-sheet" role="menu" aria-label="Open tabs">
          {tabs.map((t) => (
            <div
              key={t.id}
              className={`wb-mobile-tab-row${t.id === activeTab.id ? " active" : ""}`}
            >
              <button
                type="button"
                className="wb-mobile-tab-pick"
                onClick={() => {
                  onActivateTab(t.id);
                  setMobileTabsOpen(false);
                }}
              >
                <FileIcon name={fileBasename(t.document.path)} />
                <span className="clip">{fileBasename(t.document.path)}</span>
              </button>
              <button
                type="button"
                className="wb-mobile-tab-del"
                aria-label={`Close ${fileBasename(t.document.path)}`}
                onClick={() => onCloseTab(t.id)}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>
      )}

      <DocumentHost
        wsId={wsId}
        tab={activeTab}
        roots={roots}
        rootsApiSupported={rootsApiSupported}
        diffRefreshSeq={diffRefreshSeq}
        viewers={viewers}
        onModeChange={(mode) => onSetTabMode(activeTab.id, mode)}
        onOpenRef={onOpenRef}
        onOpenLineFromDiff={(line) => onOpenSourceFromDiff(activeTab, line)}
        onAsk={onAsk}
        onResolvedPath={setResolvedPath}
        onResolvedBranchBase={setResolvedBranchBase}
      />

      {isPhone ? (
        <footer className="wb-mobile-footer">
          <button
            type="button"
            className="wb-mobile-foot-btn"
            onClick={() => onSetLayoutMode("chat")}
          >
            Chat
            {chatUnread > 0 && <span className="wb-chat-unread">{chatUnread}</span>}
          </button>
          <button
            type="button"
            className="wb-mobile-foot-btn"
            aria-expanded={mobileTabsOpen}
            onClick={() => setMobileTabsOpen((o) => !o)}
          >
            Tabs ({tabs.length})
          </button>
          <button
            type="button"
            className="wb-mobile-foot-btn"
            onClick={() => handleCopyPath(activeTab)}
          >
            {copiedPath === fullPath ? "Copied" : "Copy"}
          </button>
        </footer>
      ) : (
        <footer className="wb-statusbar">
          <span className="wb-status-item">{lang ? lang.toUpperCase() : "TEXT"}</span>
          {tabRoot?.branch && <span className="wb-status-item">{tabRoot.branch}</span>}
          <span className="wb-status-spacer" />
          <span className="wb-status-item">
            {isExternal ? "External · Read-only" : "Read-only"}
          </span>
        </footer>
      )}
    </section>
  );
}
