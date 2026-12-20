import type { UiBuildsController } from "./useUiBuilds";

export { uiUrl, useUiBuilds, isPreviewHref, previewIdFromHref } from "./useUiBuilds";
export type { PreviewTarget, UiInfo, UiBuildsController, AutoReloadGuards } from "./useUiBuilds";

export function UiBuilds({ builds }: { builds: UiBuildsController }) {
  if (builds.isPreview) return null;
  if (!builds.updateAvailable && !builds.statusError) return null;
  const label = builds.statusError || "New UI available";
  return (
    <div className="ui-update" role="status">
      {label} ·{" "}
      <button type="button" onClick={() => builds.navigate()}>
        Reload
      </button>
      {!builds.statusError && (
        <button type="button" aria-label="Dismiss update" onClick={builds.dismissUpdate}>
          ×
        </button>
      )}
    </div>
  );
}
