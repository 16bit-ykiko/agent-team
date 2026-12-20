import { useEffect, useState, type Ref } from "react";
import type { SystemStatus } from "../state/useServer";
import { Icon } from "../panels/Icon";
import { buildStatusModel, type StatusViewModel } from "./statusModel";

export type FooterDensity = "normal" | "narrow" | "compact";

export function footerDensityFor(width: number): FooterDensity {
  if (width < 190) return "compact";
  if (width < 230) return "narrow";
  return "normal";
}

export function SystemStatusPanel({
  status,
  connected = true,
  accounts,
  defaultAccount,
  now,
  density = "normal",
  statusOpen = false,
  statusButtonRef,
  onOpenStatus,
  previewCount = 0,
  previewActive = false,
  previewPending = false,
  previewsOpen = false,
  previewButtonRef,
  onOpenPreviews,
}: {
  status: SystemStatus | null;
  connected?: boolean;
  accounts: string[];
  defaultAccount: string | null;
  now?: number;
  density?: FooterDensity;
  statusOpen?: boolean;
  statusButtonRef?: Ref<HTMLButtonElement>;
  onOpenStatus?: () => void;
  previewCount?: number;
  previewActive?: boolean;
  previewPending?: boolean;
  previewsOpen?: boolean;
  previewButtonRef?: Ref<HTMLButtonElement>;
  onOpenPreviews?: () => void;
}) {
  const model = buildStatusModel(status, { connected, accounts, defaultAccount, now });
  const { summary } = model;
  const showPreview = previewCount > 0 && Boolean(onOpenPreviews);
  const fullLabel = summary.label;
  const providerDisplay =
    density === "compact"
      ? summary.compactLabel
      : density === "narrow"
        ? summary.shortProviderLabel
        : summary.providerLabel;
  const showWindow = density !== "compact" && summary.windowLabel !== null;
  const displaySecondary = density === "compact" ? summary.compactSecondary : summary.secondary;

  return (
    <div className="sidebar-footer" data-density={density}>
      <button
        ref={statusButtonRef}
        type="button"
        className={`status-footer-trigger${statusOpen ? " is-open" : ""}`}
        aria-expanded={statusOpen}
        aria-haspopup="dialog"
        aria-label={
          summary.pctText
            ? `System status: ${fullLabel} ${summary.pctText}, ${summary.secondary}`
            : `System status: ${fullLabel}, ${summary.secondary}`
        }
        onClick={onOpenStatus}
      >
        <span className="status-footer-primary">
          <span className="status-footer-name" title={fullLabel}>
            <span className="status-footer-provider clip">{providerDisplay}</span>
            {showWindow && <span className="status-footer-win">{summary.windowLabel}</span>}
          </span>
          {summary.pctText && (
            <span className="status-footer-pct" data-severity={summary.severity}>
              {summary.pctText.endsWith(" left") ? (
                <>
                  <span className="status-footer-pct-num">{summary.pctText.slice(0, -5)}</span>
                  <span className="status-footer-pct-unit"> left</span>
                </>
              ) : (
                summary.pctText
              )}
            </span>
          )}
        </span>
        <span className="status-footer-secondary">
          <span className="status-footer-host clip">{displaySecondary}</span>
          <Icon name="chevronUp" className="status-footer-chevron" />
        </span>
      </button>
      {showPreview && (
        <button
          ref={previewButtonRef}
          type="button"
          className={`status-footer-preview${previewActive ? " is-active" : ""}${previewsOpen ? " is-open" : ""}`}
          aria-expanded={previewsOpen}
          aria-haspopup="dialog"
          aria-label={`UI Previews (${previewCount})`}
          title={`UI Previews (${previewCount})`}
          onClick={onOpenPreviews}
        >
          <Icon name="preview" />
          {density === "normal" && (
            <span className="status-footer-preview-count">{previewCount}</span>
          )}
          {previewPending && <span className="status-footer-preview-dot" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

export function StatusDetails({
  status,
  connected,
  accounts,
  defaultAccount,
  onSetDefault,
  now: externalNow,
}: {
  status: SystemStatus | null;
  connected: boolean;
  accounts: string[];
  defaultAccount: string | null;
  onSetDefault: (account: string | null) => void;
  now?: number;
}) {
  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    if (externalNow !== undefined) return;
    const id = setInterval(() => setTickNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [externalNow]);

  const model: StatusViewModel = buildStatusModel(status, {
    connected,
    accounts,
    defaultAccount,
    now: externalNow ?? tickNow,
  });

  return (
    <div className="status-details">
      <div className="status-details-quotas">
        <div className="status-section-head">
          <span className="status-section-title">AI quotas</span>
          <span className="status-section-sub">Remaining</span>
        </div>
        {model.groups.length === 0 ? (
          <div className="status-quota-empty">
            {!connected
              ? "Offline — last known quota unavailable."
              : !status
                ? "Connecting…"
                : "No AI quota windows reported."}
          </div>
        ) : (
          <div className="status-groups">
            {model.groups.map((group) => (
              <section
                key={group.key}
                className={`status-group${group.stale ? " is-stale" : ""}`}
                aria-label={group.displayName}
              >
                <div className="status-group-head">
                  <span className="status-group-identity">
                    <span className="status-group-name clip">{group.displayName}</span>
                    {group.metaTag && <span className="status-group-tag">{group.metaTag}</span>}
                    {group.isDefault && <span className="status-group-badge">Default</span>}
                  </span>
                  {group.stale ? (
                    <span className="status-group-age is-stale">
                      {group.ageText ? `Stale · ${group.ageText}` : "Stale"}
                    </span>
                  ) : (
                    group.ageText && <span className="status-group-age">{group.ageText}</span>
                  )}
                </div>
                <div className="status-window-list">
                  {group.windows.map((win) => (
                    <div
                      key={win.key}
                      className={`status-window${win.isMostConstrained ? " is-constrained" : ""}`}
                    >
                      <div className="status-window-row">
                        <span className="status-window-id">{win.id}</span>
                        <span
                          className="status-window-bar"
                          role="progressbar"
                          aria-label={`${group.displayName} ${win.id} remaining`}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={
                            win.remaining === null ? undefined : Math.round(win.remaining * 100)
                          }
                          aria-valuetext={win.pctText}
                        >
                          <span
                            className="status-window-fill"
                            data-severity={group.stale ? "stale" : win.severity}
                            style={{ width: `${win.barPct}%` }}
                          />
                        </span>
                        <span
                          className="status-window-pct"
                          data-severity={group.stale ? "stale" : win.severity}
                        >
                          {win.pctText}
                        </span>
                      </div>
                      <div className="status-window-sub">
                        {win.exhausted ? (
                          <>
                            <span className="status-window-exhausted">Exhausted</span>
                            <span> · {win.resetDisplay}</span>
                          </>
                        ) : (
                          win.resetDisplay
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>

      <div className="status-details-foot">
        {accounts.length > 0 && (
          <div className="status-account-section">
            <div className="status-account-row">
              <label className="status-account-label" htmlFor="status-default-account">
                Default account
              </label>
              <select
                id="status-default-account"
                className="status-account-select"
                value={defaultAccount ?? ""}
                disabled={!connected}
                onChange={(e) => onSetDefault(e.target.value || null)}
              >
                <option value="">local</option>
                {accounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </div>
            <div className="status-account-hint">For agents without a pinned account.</div>
          </div>
        )}
        <div className="status-host-strip">
          <div className="status-host-head">Host</div>
          <div className="status-host-metrics">
            <span>
              <span className="status-host-key">CPU</span>{" "}
              <strong className="status-host-val">{model.host.cpuText}</strong>
            </span>
            <span>
              <span className="status-host-key">Mem</span>{" "}
              <strong className="status-host-val">{model.host.memDetail}</strong>
            </span>
          </div>
          {model.host.metaLine && <div className="status-host-meta">{model.host.metaLine}</div>}
        </div>
      </div>
    </div>
  );
}
