import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Server } from "../state/useServer";
import { formatRelative } from "../format";
import { Icon } from "../panels/Icon";

interface Preview {
  id: string;
  label: string;
  branch: string;
  publishedAt: number;
  buildId: string;
}

interface Info {
  current: { id: string; buildId: string };
  previews: Preview[];
}

type Props = Pick<Server, "build" | "pendingWork"> & {
  activeWsId: string | null;
  open: boolean;
  close: () => void;
};

export function uiUrl(href: string, id: string, ws: string | null) {
  const base = new URL(href);
  const preview = /\/preview\/[a-f0-9]{8}\/(index\.html)?$/.test(base.pathname);
  const root = new URL(preview ? "../../" : "./", base);
  const url = id === "production" ? root : new URL("preview/" + id + "/", root);
  if (ws) url.searchParams.set("ws", ws);
  return url.href;
}

export function UiBuilds({ build, pendingWork, activeWsId, open, close }: Props) {
  const [bar] = useState(() => document.getElementById("ui-preview"));
  const [info, setInfo] = useState<Info>();
  const [latest, setLatest] = useState(build?.current);
  const [dismissed, dismiss] = useState<string>();
  const [failure, setFailure] = useState("");
  const [expired, setExpired] = useState(false);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (import.meta.env.DEV || document.visibilityState !== "visible" || request.current) return;
    const started = generation.current;
    const controller = new AbortController();
    request.current = controller;
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch("./api/ui", { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setFailure(
          response.status === 401
            ? "Sign in"
            : response.status === 404 && bar
              ? "Preview removed"
              : "Refresh failed",
        );
        return;
      }
      const data = (await response.json()) as Info;
      if (controller.signal.aborted) return;
      if (started === generation.current) setLatest(data.current.buildId);
      setInfo(data);
      setFailure("");
    } catch {
      if (!controller.signal.aborted) setFailure("Refresh failed");
    } finally {
      clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }, [bar]);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    const check = () => {
      void refresh();
    };
    const preload = () => setExpired(true);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("vite:preloadError", preload);
    const timer = setInterval(check, 4000);
    check();
    return () => {
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("vite:preloadError", preload);
    };
  }, [refresh]);
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);
  useLayoutEffect(() => {
    generation.current++;
    if (build) setLatest(build.current);
  }, [build]);

  const navigate = useCallback(
    (id?: string) => {
      const pending = pendingWork.current();
      if (pending === "busy")
        return window.alert(
          "Finish or cancel the current recording, transcription, input or send first.",
        );
      if (
        pending &&
        !window.confirm("Discard unsent drafts, selections and recordings in all workspaces?")
      )
        return;
      if (id) window.location.assign(uiUrl(window.location.href, id, activeWsId));
      else {
        const url = new URL(window.location.href);
        if (activeWsId) url.searchParams.set("ws", activeWsId);
        history.replaceState(history.state, "", url);
        window.location.reload();
      }
    },
    [pendingWork, activeWsId],
  );

  const update = expired || (build && latest && latest !== build.loaded && dismissed !== latest);
  const status = failure === "Sign in" || failure === "Preview removed" ? failure : "";
  useLayoutEffect(() => {
    const reload = () => navigate();
    window.addEventListener("ui:reload", reload);
    const click = (event: MouseEvent) => {
      const control = event.target instanceof Element && event.target.closest("button,a");
      if (!control) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      navigate(control.tagName === "A" ? "production" : undefined);
    };
    if (bar) {
      bar.dataset.managed = "true";
      bar.addEventListener("click", click, true);
    }
    return () => {
      window.removeEventListener("ui:reload", reload);
      if (bar) {
        delete bar.dataset.managed;
        bar.removeEventListener("click", click, true);
      }
    };
  }, [bar, navigate]);
  useLayoutEffect(() => {
    const text = bar?.querySelector("span");
    if (text) text.textContent = status || (update ? "Updated" : "");
  }, [bar, status, update]);
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open, close]);

  return (
    <>
      {!bar && (update || status) && (
        <div className="ui-update" role="status">
          {status || "New UI available"} · <button onClick={() => navigate()}>Reload</button>
          {!status && (
            <button
              aria-label="Dismiss update"
              onClick={() => {
                dismiss(latest);
                setExpired(false);
              }}
            >
              ×
            </button>
          )}
        </div>
      )}
      {open && (
        <div className="dialog-overlay ui-picker" onClick={close}>
          <section
            className="dialog"
            role="dialog"
            aria-modal="true"
            aria-label="UI Previews"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ui-picker-handle" aria-hidden="true" />
            <header>
              <div className="ui-picker-heading">
                <strong>UI Previews</strong>
                <p>Uses live workspace data</p>
              </div>
              <div className="ui-picker-actions">
                <button
                  type="button"
                  className="ui-picker-icon-btn"
                  aria-label="Refresh"
                  title="Refresh"
                  onClick={() => void refresh()}
                >
                  <Icon name="reload" />
                </button>
                <button
                  type="button"
                  className="ui-picker-icon-btn"
                  aria-label="Close"
                  title="Close"
                  onClick={close}
                >
                  <Icon name="close" />
                </button>
              </div>
            </header>
            {failure && (
              <p className="ui-picker-error" role="alert">
                {failure}
              </p>
            )}
            <div className="ui-picker-list">
              {[
                { id: "production", label: "Production", branch: "", publishedAt: 0 },
                ...(info?.previews ?? []),
              ].map((item, idx) => {
                const active = item.id === (info?.current.id ?? (!bar ? "production" : undefined));
                return (
                  <div
                    key={item.id}
                    className={
                      idx === 0 && (info?.previews.length ?? 0) > 0
                        ? "ui-target-wrap ui-target-prod"
                        : "ui-target-wrap"
                    }
                  >
                    <button
                      type="button"
                      className="ui-target"
                      aria-current={active ? "true" : undefined}
                      onClick={() => (active ? close() : navigate(item.id))}
                    >
                      <span
                        className={`ui-target-dot${active ? " active" : ""}`}
                        aria-hidden="true"
                      />
                      <span className="ui-target-info clip">
                        <span className="ui-target-label clip">{item.label}</span>
                        {item.branch && (
                          <small className="clip">
                            {item.branch} · {formatRelative(item.publishedAt)}
                          </small>
                        )}
                      </span>
                      {active ? (
                        <span className="ui-target-active" aria-label="Active">
                          <Icon name="check" />
                        </span>
                      ) : (
                        <span className="ui-target-chevron" aria-hidden="true">
                          <Icon name="chevron" />
                        </span>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
