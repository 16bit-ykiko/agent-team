import { lazy } from "react";
import { Icon } from "../panels/Icon";
import { LazyView } from "../shell/LazyView";
import type { ChangedFile } from "../panels/ChangesView";
import type { DiffComparison, EditorTab, FileRootDescriptor, InlineSectionsState } from "./model";
import type { RevealRequest } from "./useWorkbench";

const ExplorerView = lazy(async () => ({
  default: (await import("./ExplorerView")).ExplorerView,
}));
const ChangesSidebar = lazy(async () => ({
  default: (await import("./ChangesSidebar")).ChangesSidebar,
}));

export interface InlineWorkspacePanelProps {
  wsId: string;
  dirtyCount: number;
  sections: InlineSectionsState;
  roots: FileRootDescriptor[];
  activeRoot: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  activeTab: EditorTab | null;
  expandedDirectories: string[];
  revealRequest: RevealRequest | null;
  onToggleSection: (section: "changes" | "files") => void;
  onExpandedChange: (dirs: string[]) => void;
  onOpenFile: (params: { root: FileRootDescriptor; relPath: string; pin: boolean }) => void;
  onOpenDiff: (params: {
    root: FileRootDescriptor;
    file: ChangedFile;
    comparison: DiffComparison;
    against?: string;
    pin: boolean;
  }) => void;
  onOpenQuickOpen: () => void;
  onRefreshChanges: () => void;
  rememberKnownFiles: (rootId: string, paths: string[]) => void;
}

export function InlineWorkspacePanel({
  wsId,
  dirtyCount,
  sections,
  roots,
  activeRoot,
  rootsApiSupported,
  activeTab,
  expandedDirectories,
  revealRequest,
  onToggleSection,
  onExpandedChange,
  onOpenFile,
  onOpenDiff,
  onOpenQuickOpen,
  onRefreshChanges,
  rememberKnownFiles,
}: InlineWorkspacePanelProps) {
  // Scope inline views strictly to the active session's own checkout.
  const activeRoots = activeRoot ? [activeRoot] : roots.slice(0, 1);

  return (
    <div
      className="ws-inline-panel"
      aria-label="Workspace files and changes"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ws-inline-toggles">
        <button
          type="button"
          className={`ws-inline-toggle${sections.changesOpen ? " open" : ""}`}
          aria-expanded={sections.changesOpen}
          aria-label="Changes"
          onClick={() => onToggleSection("changes")}
        >
          <span
            className={`explorer-caret${sections.changesOpen ? " open" : ""}`}
            aria-hidden="true"
          >
            ▸
          </span>
          <Icon name="changes" className="ws-inline-icon" />
          <span>Changes</span>
          {dirtyCount > 0 && <span className="ws-inline-count">{dirtyCount}</span>}
        </button>

        <button
          type="button"
          className={`ws-inline-toggle${sections.filesOpen ? " open" : ""}`}
          aria-expanded={sections.filesOpen}
          aria-label="Files"
          onClick={() => onToggleSection("files")}
        >
          <span className={`explorer-caret${sections.filesOpen ? " open" : ""}`} aria-hidden="true">
            ▸
          </span>
          <Icon name="files" className="ws-inline-icon" />
          <span>Files</span>
        </button>

        <button
          type="button"
          className="ws-inline-qo"
          aria-label="Quick Open"
          title="Quick Open (⌘P / Ctrl+P)"
          onClick={onOpenQuickOpen}
        >
          ⌘P
        </button>
      </div>

      {sections.changesOpen && (
        <div className="ws-inline-section">
          <LazyView name="Changes">
            <ChangesSidebar
              wsId={wsId}
              roots={activeRoots}
              activeRootId={activeRoot?.id ?? null}
              rootsApiSupported={rootsApiSupported}
              activeTab={activeTab}
              onOpenDiff={onOpenDiff}
              onRefresh={onRefreshChanges}
              inline
            />
          </LazyView>
        </div>
      )}

      {sections.filesOpen && (
        <div className="ws-inline-section">
          <LazyView name="Explorer">
            <ExplorerView
              wsId={wsId}
              roots={activeRoots}
              activeRootId={activeRoot?.id ?? null}
              rootsApiSupported={rootsApiSupported}
              activeTab={activeTab}
              expandedDirectories={expandedDirectories}
              onExpandedChange={onExpandedChange}
              revealRequest={revealRequest}
              onOpenFile={onOpenFile}
              onOpenQuickOpen={onOpenQuickOpen}
              rememberKnownFiles={rememberKnownFiles}
              inline
            />
          </LazyView>
        </div>
      )}
    </div>
  );
}
