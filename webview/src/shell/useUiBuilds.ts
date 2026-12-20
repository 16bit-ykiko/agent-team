import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AUTO_RELOAD, type Server } from "../state/useServer";

export interface PreviewTarget {
  id: string;
  label: string;
  branch: string;
  publishedAt: number;
  buildId: string;
  workspaceIds?: string[];
}

export interface UiInfo {
  productionBuildId?: string;
  current: {
    id: string;
    buildId: string;
    label?: string;
    branch?: string;
    publishedAt?: number;
    workspaceIds?: string[];
  };
  previews: PreviewTarget[];
}

const PREVIEW_PATH_RE = /\/preview\/([a-f0-9]{8})\/(?:index\.html)?$/;
const BUILD_STABILITY_MS = 1000;
const INTERACTION_IDLE_MS = 2000;
const POLL_INTERVAL_MS = 4000;

interface ReloadAttemptRecord {
  loadedBuildId: string;
  attemptedBuildId: string;
  attemptedAt: number;
}

export function isPreviewHref(href: string): boolean {
  try {
    return PREVIEW_PATH_RE.test(new URL(href).pathname);
  } catch {
    return false;
  }
}

export function previewIdFromHref(href: string): string | null {
  try {
    return PREVIEW_PATH_RE.exec(new URL(href).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function uiUrl(href: string, id: string, ws: string | null): string {
  const base = new URL(href);
  const preview = PREVIEW_PATH_RE.test(base.pathname);
  const root = new URL(preview ? "../../" : "./", base);
  const url = id === "production" ? root : new URL("preview/" + id + "/", root);
  if (ws) url.searchParams.set("ws", ws);
  return url.href;
}

function reloadRecordKey(href: string, targetId: string): string {
  try {
    const base = new URL(href);
    const preview = PREVIEW_PATH_RE.test(base.pathname);
    const root = new URL(preview ? "../../" : "./", base);
    return `agentTeamUiReload:${root.pathname}:${targetId}`;
  } catch {
    return `agentTeamUiReload:/:${targetId}`;
  }
}

function readReloadRecord(key: string): { available: boolean; record: ReloadAttemptRecord | null } {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return { available: true, record: null };
    const parsed = JSON.parse(raw) as Partial<ReloadAttemptRecord>;
    if (
      typeof parsed.loadedBuildId === "string" &&
      typeof parsed.attemptedBuildId === "string" &&
      typeof parsed.attemptedAt === "number"
    ) {
      return {
        available: true,
        record: {
          loadedBuildId: parsed.loadedBuildId,
          attemptedBuildId: parsed.attemptedBuildId,
          attemptedAt: parsed.attemptedAt,
        },
      };
    }
    return { available: true, record: null };
  } catch {
    return { available: false, record: null };
  }
}

function writeReloadRecord(key: string, record: ReloadAttemptRecord): boolean {
  try {
    sessionStorage.setItem(key, JSON.stringify(record));
    sessionStorage.setItem(AUTO_RELOAD, "1");
    return true;
  } catch {
    return false;
  }
}

function clearReloadRecord(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

function isEditableFocused(): boolean {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return false;
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    return true;
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

export interface AutoReloadGuards {
  connected: boolean;
  pickMode: boolean;
  boxArmed: boolean;
  isPaintingRef: React.RefObject<boolean>;
  hasOpenOverlay: boolean;
  hasActiveSearch: boolean;
  hasActiveJump: boolean;
  messagesContainerRef: React.RefObject<HTMLDivElement | null>;
}

export interface UseUiBuildsOptions {
  build: Server["build"];
  pendingWork: Server["pendingWork"];
  activeWsId: string | null;
  guards: AutoReloadGuards;
  popoverOpen?: boolean;
  reloadFn?: () => void;
  assignFn?: (url: string) => void;
}

export type UiBuildsController = ReturnType<typeof useUiBuilds>;

export function useUiBuilds({
  build,
  pendingWork,
  activeWsId,
  guards,
  popoverOpen = false,
  reloadFn,
  assignFn,
}: UseUiBuildsOptions) {
  const [legacyBar] = useState(() => document.getElementById("ui-preview"));
  const [info, setInfo] = useState<UiInfo>();
  const [legacyProdBuildId, setLegacyProdBuildId] = useState<string>("");
  const [latest, setLatest] = useState<string | undefined>(build?.current);
  const [latestSince, setLatestSince] = useState<number>(() => Date.now());
  const [dismissed, setDismissed] = useState<string>();
  const [failure, setFailure] = useState("");
  const [expired, setExpired] = useState(false);
  const [deferReason, setDeferReason] = useState<string | null>(null);
  const [freshAfterShow, setFreshAfterShow] = useState(true);

  const isPreview = isPreviewHref(window.location.href) || Boolean(legacyBar);
  const currentTargetId =
    info?.current.id ??
    previewIdFromHref(window.location.href) ??
    (legacyBar ? "preview" : "production");
  const loadedBuild = build?.loaded ?? info?.current.buildId;

  const latestRef = useRef<string | undefined>(build?.current);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const reloadingRef = useRef(false);
  const lastInteractionAtRef = useRef(0);
  const activePointersRef = useRef(new Set<number>());
  const activeTouchesRef = useRef(0);
  const composingRef = useRef(false);
  const reconnectBuildRef = useRef<string | null>(null);
  const lastInitSeqRef = useRef<number>(build?.initSeq ?? 0);

  const guardsRef = useRef(guards);
  guardsRef.current = guards;
  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;
  const pendingWorkRef = useRef(pendingWork);
  pendingWorkRef.current = pendingWork;

  const updateLatest = useCallback((nextId: string | undefined) => {
    if (!nextId || nextId === latestRef.current) return;
    latestRef.current = nextId;
    setLatest(nextId);
    setLatestSince(Date.now());
  }, []);

  // Clear loop-guard record once the expected build is actually running.
  useEffect(() => {
    if (!loadedBuild || import.meta.env.DEV) return;
    const key = reloadRecordKey(window.location.href, currentTargetId);
    const { available, record } = readReloadRecord(key);
    if (!available) return;
    if (record && record.attemptedBuildId === loadedBuild) {
      clearReloadRecord(key);
    }
  }, [loadedBuild, currentTargetId]);

  const refresh = useCallback(async () => {
    if (import.meta.env.DEV || document.visibilityState !== "visible" || request.current) return;
    const started = generation.current;
    const controller = new AbortController();
    let timedOut = false;
    request.current = controller;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10_000);
    try {
      const response = await fetch("./api/ui", { cache: "no-store", signal: controller.signal });
      if (controller.signal.aborted || started !== generation.current) return;
      if (!response.ok) {
        setFailure(
          response.status === 401
            ? "Sign in"
            : response.status === 404 && isPreview
              ? "Preview removed"
              : "Refresh failed",
        );
        return;
      }
      const data = (await response.json()) as UiInfo;
      if (controller.signal.aborted || started !== generation.current) return;
      updateLatest(data.current.buildId);
      setInfo(data);
      setFailure("");
      setFreshAfterShow(true);

      // Compatibility path while an older backend lacks `productionBuildId`.
      if (isPreview && !data.productionBuildId && !legacyProdBuildId) {
        try {
          const prodUrl = new URL("../../api/ui", window.location.href).href;
          const prodRes = await fetch(prodUrl, { cache: "no-store", signal: controller.signal });
          if (prodRes.ok && !controller.signal.aborted && started === generation.current) {
            const prodData = (await prodRes.json()) as UiInfo;
            if (prodData.current?.buildId) setLegacyProdBuildId(prodData.current.buildId);
          }
        } catch {}
      }
    } catch {
      if (started !== generation.current) return;
      if (timedOut || !controller.signal.aborted) setFailure("Refresh failed");
    } finally {
      clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }, [isPreview, legacyProdBuildId, updateLatest]);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        setFreshAfterShow(false);
        return;
      }
      void refresh();
    };
    const check = () => {
      void refresh();
    };
    const preload = () => setExpired(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("vite:preloadError", preload);
    const timer = setInterval(check, POLL_INTERVAL_MS);
    check();
    return () => {
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("vite:preloadError", preload);
    };
  }, [refresh]);

  useEffect(() => {
    if (popoverOpen) void refresh();
  }, [popoverOpen, refresh]);

  const buildLoaded = build?.loaded;
  const buildCurrent = build?.current;
  const buildInitSeq = build?.initSeq;

  useLayoutEffect(() => {
    generation.current++;
    if (buildCurrent && buildLoaded) {
      updateLatest(buildCurrent);
      if (buildInitSeq !== undefined && buildInitSeq !== lastInitSeqRef.current) {
        lastInitSeqRef.current = buildInitSeq;
        reconnectBuildRef.current = buildCurrent !== buildLoaded ? buildCurrent : null;
      }
    }
  }, [buildLoaded, buildCurrent, buildInitSeq, updateLatest]);

  // Track user interactions for idle auto-reload safety (ignoring streamed output).
  useEffect(() => {
    if (import.meta.env.DEV) return;
    const pointers = activePointersRef.current;
    const bump = () => {
      lastInteractionAtRef.current = Date.now();
    };
    const onPointerDown = (e: PointerEvent) => {
      pointers.add(e.pointerId);
      bump();
    };
    const onPointerUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      bump();
    };
    const onTouch = (e: TouchEvent) => {
      activeTouchesRef.current = e.touches.length;
      bump();
    };
    const onBlur = () => {
      pointers.clear();
      activeTouchesRef.current = 0;
    };
    const onCompStart = () => {
      composingRef.current = true;
      bump();
    };
    const onCompEnd = () => {
      composingRef.current = false;
      bump();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    window.addEventListener("lostpointercapture", onPointerUp, true);
    window.addEventListener("keydown", bump, true);
    window.addEventListener("input", bump, true);
    window.addEventListener("wheel", bump, { capture: true, passive: true });
    window.addEventListener("touchstart", onTouch, { capture: true, passive: true });
    window.addEventListener("touchend", onTouch, { capture: true, passive: true });
    window.addEventListener("touchcancel", onTouch, { capture: true, passive: true });
    window.addEventListener("blur", onBlur);
    window.addEventListener("compositionstart", onCompStart, true);
    window.addEventListener("compositionend", onCompEnd, true);
    return () => {
      pointers.clear();
      activeTouchesRef.current = 0;
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      window.removeEventListener("lostpointercapture", onPointerUp, true);
      window.removeEventListener("keydown", bump, true);
      window.removeEventListener("input", bump, true);
      window.removeEventListener("wheel", bump, true);
      window.removeEventListener("touchstart", onTouch, true);
      window.removeEventListener("touchend", onTouch, true);
      window.removeEventListener("touchcancel", onTouch, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("compositionstart", onCompStart, true);
      window.removeEventListener("compositionend", onCompEnd, true);
    };
  }, []);

  const performReload = useCallback(
    (wsId: string | null) => {
      const url = new URL(window.location.href);
      if (wsId) url.searchParams.set("ws", wsId);
      try {
        history.replaceState(history.state, "", url);
      } catch {}
      if (reloadFn) reloadFn();
      else window.location.reload();
    },
    [reloadFn],
  );

  const navigate = useCallback(
    (id?: string, targetWsId?: string | null) => {
      const ws = targetWsId !== undefined ? targetWsId : activeWsIdRef.current;
      const pending = pendingWorkRef.current.current();
      if (pending === "busy") {
        window.alert("Finish or cancel the current recording, transcription, input or send first.");
        return false;
      }
      if (
        pending &&
        !window.confirm("Discard unsent drafts, selections and recordings in all workspaces?")
      ) {
        return false;
      }
      if (id) {
        const dest = uiUrl(window.location.href, id, ws);
        if (assignFn) assignFn(dest);
        else window.location.assign(dest);
      } else {
        performReload(ws);
      }
      return true;
    },
    [assignFn, performReload],
  );

  const productionBuildId =
    (info?.productionBuildId && info.productionBuildId.trim()) ||
    (info?.current.id === "production" ? info.current.buildId : "") ||
    legacyProdBuildId;

  const currentInfo = info?.current;
  const infoPreviews = info?.previews;
  const loadedBuildId = build?.loaded;

  const distinctPreviews = useMemo(() => {
    const raw = infoPreviews ?? [];
    if (!productionBuildId) return raw;
    return raw.filter((p) => !p.buildId || p.buildId !== productionBuildId);
  }, [infoPreviews, productionBuildId]);

  const currentPreview = useMemo(() => {
    if (!isPreview) return null;
    const id = currentInfo?.id ?? previewIdFromHref(window.location.href);
    if (!id || id === "production") return null;
    const found = infoPreviews?.find((p) => p.id === id);
    if (found) return found;
    if (currentInfo && currentInfo.id === id && currentInfo.label) {
      return {
        id: currentInfo.id,
        label: currentInfo.label,
        branch: currentInfo.branch ?? "",
        publishedAt: currentInfo.publishedAt ?? 0,
        buildId: currentInfo.buildId || loadedBuildId || "",
        workspaceIds: currentInfo.workspaceIds,
      };
    }
    return {
      id,
      label: id,
      branch: "",
      publishedAt: 0,
      buildId: currentInfo?.buildId ?? loadedBuildId ?? "",
    };
  }, [isPreview, currentInfo, infoPreviews, loadedBuildId]);

  const matchesProduction = Boolean(
    isPreview &&
    productionBuildId &&
    latest &&
    latest === productionBuildId &&
    failure !== "Preview removed",
  );

  const hasNewBuild = Boolean(build && latest && latest !== build.loaded);
  const updateAvailable = expired || (hasNewBuild && dismissed !== latest);
  const statusError = failure === "Sign in" || failure === "Preview removed" ? failure : "";

  const wantsAutoReload = Boolean(
    !import.meta.env.DEV &&
    hasNewBuild &&
    !expired &&
    !matchesProduction &&
    (isPreview || reconnectBuildRef.current === latest),
  );

  const evaluateAutoReloadBlock = useCallback((): {
    canReload: boolean;
    reason: string | null;
    retryAfterMs: number | null;
  } => {
    if (!wantsAutoReload || !build || !latest || reloadingRef.current) {
      return { canReload: false, reason: null, retryAfterMs: null };
    }
    if (failure) {
      return {
        canReload: false,
        reason: failure === "Preview removed" ? "Preview was removed." : "Waiting for connection.",
        retryAfterMs: null,
      };
    }
    if (!freshAfterShow) {
      return { canReload: false, reason: "Checking preview status…", retryAfterMs: null };
    }
    const g = guardsRef.current;
    if (!g.connected) {
      return { canReload: false, reason: "Waiting for connection.", retryAfterMs: null };
    }
    if (document.visibilityState !== "visible") {
      return { canReload: false, reason: "Waiting for visible tab.", retryAfterMs: null };
    }
    if (typeof document.hasFocus === "function" && !document.hasFocus()) {
      return { canReload: false, reason: "Waiting for window focus.", retryAfterMs: 1000 };
    }
    const pending = pendingWorkRef.current.current();
    if (pending === "busy") {
      return {
        canReload: false,
        reason: "Waiting for recording, upload, or send.",
        retryAfterMs: 500,
      };
    }
    if (pending === "draft") {
      return { canReload: false, reason: "Waiting for your draft.", retryAfterMs: 500 };
    }
    if (g.pickMode || g.boxArmed || g.isPaintingRef.current) {
      return { canReload: false, reason: "Waiting while annotating.", retryAfterMs: 500 };
    }
    if (composingRef.current || isEditableFocused()) {
      return { canReload: false, reason: "Waiting while typing.", retryAfterMs: 500 };
    }
    if (activePointersRef.current.size > 0 || activeTouchesRef.current > 0) {
      return { canReload: false, reason: "Waiting for pointer gesture.", retryAfterMs: 500 };
    }
    if (
      g.hasOpenOverlay ||
      document.querySelector(".dialog-overlay, .media-lightbox, .board-overlay")
    ) {
      return {
        canReload: false,
        reason: "Paused while a panel or dialog is open.",
        retryAfterMs: 500,
      };
    }
    if (g.hasActiveSearch || g.hasActiveJump) {
      return { canReload: false, reason: "Paused during history search.", retryAfterMs: 500 };
    }
    const scroller = g.messagesContainerRef.current;
    if (scroller && scroller.scrollHeight > scroller.clientHeight) {
      const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (dist > 24) {
        return {
          canReload: false,
          reason: "Paused while reading earlier messages.",
          retryAfterMs: 500,
        };
      }
    }

    const now = Date.now();
    const stableLeft = BUILD_STABILITY_MS - (now - latestSince);
    if (stableLeft > 0) {
      return {
        canReload: false,
        reason: "Waiting for build to settle…",
        retryAfterMs: stableLeft + 25,
      };
    }
    if (lastInteractionAtRef.current > 0) {
      const idleLeft = INTERACTION_IDLE_MS - (now - lastInteractionAtRef.current);
      if (idleLeft > 0) {
        return {
          canReload: false,
          reason: "Waiting for a brief pause…",
          retryAfterMs: idleLeft + 25,
        };
      }
    }

    const key = reloadRecordKey(window.location.href, currentTargetId);
    const { available, record } = readReloadRecord(key);
    if (!available) {
      return {
        canReload: false,
        reason: "Automatic reload unavailable — reload manually.",
        retryAfterMs: null,
      };
    }
    if (record && record.attemptedBuildId === latest) {
      return {
        canReload: false,
        reason: "Previous automatic reload did not apply — reload manually.",
        retryAfterMs: null,
      };
    }

    return { canReload: true, reason: null, retryAfterMs: null };
  }, [wantsAutoReload, build, latest, failure, freshAfterShow, latestSince, currentTargetId]);

  // Evaluate and schedule safe automatic reload.
  useEffect(() => {
    if (!wantsAutoReload || !build || !latest) {
      setDeferReason(null);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const runCheck = () => {
      if (reloadingRef.current) return;
      const verdict = evaluateAutoReloadBlock();
      if (verdict.canReload) {
        const key = reloadRecordKey(window.location.href, currentTargetId);
        const ok = writeReloadRecord(key, {
          loadedBuildId: build.loaded,
          attemptedBuildId: latest,
          attemptedAt: Date.now(),
        });
        if (!ok) {
          setDeferReason("Automatic reload unavailable — reload manually.");
          return;
        }
        reloadingRef.current = true;
        setDeferReason(null);
        performReload(activeWsIdRef.current);
        return;
      }
      setDeferReason(verdict.reason);
      if (verdict.retryAfterMs !== null) {
        timer = setTimeout(runCheck, verdict.retryAfterMs);
      }
    };

    runCheck();
    const wake = () => {
      if (timer) clearTimeout(timer);
      runCheck();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [
    wantsAutoReload,
    build,
    latest,
    currentTargetId,
    freshAfterShow,
    evaluateAutoReloadBlock,
    performReload,
    guards.connected,
    guards.pickMode,
    guards.boxArmed,
    guards.hasOpenOverlay,
    guards.hasActiveSearch,
    guards.hasActiveJump,
  ]);

  // Signal ui:ready to the native crash-rescue watchdog once preview chrome commits,
  // and keep compatibility with legacy `#ui-preview` bar until backend deploys.
  useLayoutEffect(() => {
    document.documentElement.dataset.uiReady = "1";
    window.dispatchEvent(new CustomEvent("ui:ready"));
  }, []);

  useLayoutEffect(() => {
    const reload = () => {
      navigate();
    };
    window.addEventListener("ui:reload", reload);
    const click = (event: MouseEvent) => {
      const control = event.target instanceof Element && event.target.closest("button,a");
      if (!control) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      navigate(control.tagName === "A" ? "production" : undefined);
    };
    if (legacyBar) {
      legacyBar.dataset.managed = "true";
      legacyBar.addEventListener("click", click, true);
    }
    return () => {
      window.removeEventListener("ui:reload", reload);
      if (legacyBar) {
        delete legacyBar.dataset.managed;
        legacyBar.removeEventListener("click", click, true);
      }
    };
  }, [legacyBar, navigate]);

  useLayoutEffect(() => {
    const text = legacyBar?.querySelector("span");
    if (text) text.textContent = statusError || (updateAvailable ? "Updated" : "");
  }, [legacyBar, statusError, updateAvailable]);

  const dismissUpdate = useCallback(() => {
    setDismissed(latest);
    setExpired(false);
  }, [latest]);

  const hasPreviewsSurface = isPreview || distinctPreviews.length > 0;
  const pendingPreviewIndicator = Boolean(isPreview && (updateAvailable || statusError));

  return {
    info,
    isPreview,
    hasLegacyBar: Boolean(legacyBar),
    currentTargetId,
    currentPreview,
    productionBuildId,
    distinctPreviews,
    hasPreviewsSurface,
    matchesProduction,
    latest,
    updateAvailable,
    pendingPreviewIndicator,
    deferReason,
    failure,
    statusError,
    refresh,
    navigate,
    dismissUpdate,
  };
}
