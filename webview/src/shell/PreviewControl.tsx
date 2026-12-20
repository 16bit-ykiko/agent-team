import type { Ref } from "react";
import type { Project, Workspace } from "../state/useServer";
import { formatRelative } from "../format";
import { Icon } from "../panels/Icon";
import type { PreviewTarget, UiBuildsController } from "./useUiBuilds";

export type HeaderPreviewCompaction = "full" | "compact" | "tight";

export function previewCompactionFor(width: number): HeaderPreviewCompaction {
  if (width < 460) return "tight";
  if (width < 600) return "compact";
  return "full";
}

export function previewDisplayMeta(
  preview: PreviewTarget,
  workspaces: Workspace[],
  projects: Project[],
): { title: string; detail: string } {
  const matched = preview.workspaceIds?.length
    ? workspaces.filter((w) => preview.workspaceIds!.includes(w.id) && w.archivedAt == null)
    : [];
  const meaningfulBranch = preview.branch && preview.branch !== "HEAD" ? preview.branch : "";

  if (matched.length === 1) {
    return {
      title: matched[0].name,
      detail: meaningfulBranch || preview.label,
    };
  }
  if (matched.length > 1) {
    const projectNames = [
      ...new Set(
        matched
          .map((w) => projects.find((p) => p.id === w.projectLink?.projectId)?.name || w.project)
          .filter(Boolean),
      ),
    ];
    return {
      title: meaningfulBranch || preview.label,
      detail:
        projectNames.length === 1
          ? `${projectNames[0]} · ${matched.length} sessions`
          : `${matched.length} sessions`,
    };
  }
  if (meaningfulBranch) {
    const projectMatch = projects.find(
      (p) => !p.archivedAt && (p.name === preview.label || p.root.endsWith(`/${preview.label}`)),
    );
    if (projectMatch) {
      return {
        title: `${projectMatch.name} · ${meaningfulBranch}`,
        detail: preview.label,
      };
    }
    return {
      title: meaningfulBranch,
      detail: preview.label !== meaningfulBranch ? preview.label : "",
    };
  }
  return { title: preview.label, detail: "" };
}

export function shortBranchLabel(preview: PreviewTarget | null): string {
  if (!preview) return "";
  const raw = preview.branch && preview.branch !== "HEAD" ? preview.branch : preview.label;
  if (!raw) return "";
  // Drop common branch prefixes like "feat/" for compact header pill readability.
  const parts = raw.split("/");
  return parts.length > 1 ? parts[parts.length - 1] : raw;
}

export function PreviewHeaderControl({
  builds,
  compaction = "full",
  switcherOpen,
  triggerRef,
  onOpenSwitcher,
}: {
  builds: UiBuildsController;
  compaction?: HeaderPreviewCompaction;
  switcherOpen: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  onOpenSwitcher: () => void;
}) {
  if (!builds.isPreview) return null;
  const branch = shortBranchLabel(builds.currentPreview);
  const fullBranch = builds.currentPreview?.branch || builds.currentPreview?.label || "Preview";

  return (
    <div className="preview-split" data-compaction={compaction}>
      <button
        ref={triggerRef}
        type="button"
        className={`preview-split-main${switcherOpen ? " is-open" : ""}`}
        aria-expanded={switcherOpen}
        aria-haspopup="dialog"
        aria-label={`Preview ${fullBranch}, switch UI build`}
        title={`Preview · ${fullBranch}`}
        onClick={onOpenSwitcher}
      >
        <Icon name="preview" className="preview-split-icon" />
        <span className="preview-split-text">
          <span className="preview-split-kind">Preview</span>
          {compaction === "full" && branch && (
            <span className="preview-split-branch clip"> · {branch}</span>
          )}
        </span>
        {builds.pendingPreviewIndicator && (
          <span className="preview-split-dot" aria-label="Update ready" />
        )}
        <Icon name="chevronDown" className="preview-split-chevron" />
      </button>
      <span className="preview-split-sep" aria-hidden="true" />
      <button
        type="button"
        className="preview-split-exit"
        title="Return to Production UI"
        onClick={() => builds.navigate("production")}
      >
        <span className="preview-split-exit-full">
          {compaction === "tight" ? "Prod" : "Production"}
        </span>
        <span className="preview-split-exit-mobile" aria-hidden="true">
          Prod
        </span>
      </button>
    </div>
  );
}

export function PreviewsList({
  builds,
  workspaces,
  projects,
  onClose,
}: {
  builds: UiBuildsController;
  workspaces: Workspace[];
  projects: Project[];
  onClose: () => void;
}) {
  const list = [...builds.distinctPreviews];
  if (
    builds.currentPreview &&
    !list.some((p) => p.id === builds.currentPreview!.id) &&
    builds.failure !== "Preview removed"
  ) {
    list.unshift(builds.currentPreview);
  }

  return (
    <div className="previews-panel">
      {builds.failure && (
        <div className="previews-banner is-error" role="alert">
          <div className="previews-banner-copy">
            <strong>{builds.failure}</strong>
            <span>
              {builds.failure === "Preview removed"
                ? "This preview build is no longer published."
                : builds.failure === "Sign in"
                  ? "Authentication expired. Reload to sign in."
                  : "Could not check UI builds."}
            </span>
          </div>
          {builds.failure === "Preview removed" ? (
            <button
              type="button"
              className="previews-banner-btn"
              onClick={() => builds.navigate("production")}
            >
              Production
            </button>
          ) : (
            <button
              type="button"
              className="previews-banner-btn"
              onClick={() =>
                builds.failure === "Sign in" ? builds.navigate() : void builds.refresh()
              }
            >
              {builds.failure === "Sign in" ? "Sign in" : "Retry"}
            </button>
          )}
        </div>
      )}

      {!builds.failure && builds.matchesProduction && (
        <div className="previews-banner is-info" role="status">
          <div className="previews-banner-copy">
            <span>Latest build matches production.</span>
          </div>
          <button
            type="button"
            className="previews-banner-btn"
            onClick={() => builds.navigate("production")}
          >
            Production
          </button>
        </div>
      )}

      {!builds.failure && !builds.matchesProduction && builds.updateAvailable && (
        <div className="previews-banner is-update" role="status">
          <span className="previews-banner-dot" aria-hidden="true" />
          <div className="previews-banner-copy">
            <strong>Update ready</strong>
            <span>{builds.deferReason ?? "A newer build is ready to load."}</span>
          </div>
          <button type="button" className="previews-banner-btn" onClick={() => builds.navigate()}>
            Reload now
          </button>
        </div>
      )}

      <div className="previews-list">
        <div className={list.length > 0 ? "previews-prod-wrap" : undefined}>
          <button
            type="button"
            className="preview-target"
            aria-current={!builds.isPreview ? "true" : undefined}
            onClick={() => (!builds.isPreview ? onClose() : builds.navigate("production"))}
          >
            <span
              className={`preview-target-icon${!builds.isPreview ? " is-active" : " is-prod"}`}
              aria-hidden="true"
            >
              {!builds.isPreview ? <Icon name="check" /> : <span className="preview-target-dot" />}
            </span>
            <span className="preview-target-body">
              <span className="preview-target-title clip">Production</span>
            </span>
          </button>
        </div>

        {list.map((item) => {
          const active = builds.isPreview && item.id === builds.currentTargetId;
          const meta = previewDisplayMeta(item, workspaces, projects);
          return (
            <button
              key={item.id}
              type="button"
              className="preview-target"
              aria-current={active ? "true" : undefined}
              onClick={() => (active ? onClose() : builds.navigate(item.id))}
            >
              <span
                className={`preview-target-icon${active ? " is-active" : ""}`}
                aria-hidden="true"
              >
                <Icon name={active ? "check" : "preview"} />
              </span>
              <span className="preview-target-body">
                <span className="preview-target-title clip">{meta.title}</span>
                {(meta.detail || item.publishedAt > 0) && (
                  <span className="preview-target-meta">
                    <span className="clip">{meta.detail}</span>
                    {item.publishedAt > 0 && (
                      <span className="preview-target-age">{formatRelative(item.publishedAt)}</span>
                    )}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="previews-footnote">Changes use live workspace data.</div>
    </div>
  );
}
