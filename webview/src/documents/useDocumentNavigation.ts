import { useCallback, useState } from "react";
import type { HtmlViewportPreset, ReaderMode, ReaderTarget } from "./documentTypes";

const MAX_HISTORY = 50;

export interface ReaderHistoryEntry {
  target: ReaderTarget;
  mode: ReaderMode;
  scrollTop: number;
  viewport: HtmlViewportPreset;
}

interface HistoryState {
  entries: ReaderHistoryEntry[];
  index: number;
  revision: number;
}

function defaultModeFor(target: ReaderTarget): ReaderMode {
  return target.line ? "source" : "preview";
}

export function useDocumentNavigation(initial: ReaderTarget) {
  const [state, setState] = useState<HistoryState>(() => ({
    entries: [
      {
        target: initial,
        mode: defaultModeFor(initial),
        scrollTop: 0,
        viewport: "responsive",
      },
    ],
    index: 0,
    revision: 0,
  }));

  const current = state.entries[state.index];

  const navigate = useCallback((next: ReaderTarget, mode?: ReaderMode) => {
    setState((prev) => {
      const cur = prev.entries[prev.index];
      const nextMode = mode ?? defaultModeFor(next);
      if (
        cur.target.path === next.path &&
        cur.target.line === next.line &&
        cur.target.endLine === next.endLine &&
        cur.target.fragment === next.fragment &&
        cur.mode === nextMode
      ) {
        return prev;
      }
      const base = prev.entries.slice(0, prev.index + 1);
      base.push({
        target: next,
        mode: nextMode,
        scrollTop: 0,
        viewport: cur.viewport,
      });
      const trimmed = base.length > MAX_HISTORY ? base.slice(base.length - MAX_HISTORY) : base;
      return {
        entries: trimmed,
        index: trimmed.length - 1,
        revision: prev.revision,
      };
    });
  }, []);

  const back = useCallback(() => {
    setState((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev));
  }, []);

  const forward = useCallback(() => {
    setState((prev) =>
      prev.index + 1 < prev.entries.length ? { ...prev, index: prev.index + 1 } : prev,
    );
  }, []);

  const setMode = useCallback((mode: ReaderMode) => {
    setState((prev) => {
      const entries = [...prev.entries];
      entries[prev.index] = { ...entries[prev.index], mode };
      return { ...prev, entries };
    });
  }, []);

  const setViewport = useCallback((viewport: HtmlViewportPreset) => {
    setState((prev) => {
      const entries = [...prev.entries];
      entries[prev.index] = { ...entries[prev.index], viewport };
      return { ...prev, entries };
    });
  }, []);

  const saveScroll = useCallback((scrollTop: number) => {
    setState((prev) => {
      const cur = prev.entries[prev.index];
      if (cur.scrollTop === scrollTop) return prev;
      const entries = [...prev.entries];
      entries[prev.index] = { ...cur, scrollTop };
      return { ...prev, entries };
    });
  }, []);

  const replacePath = useCallback((resolvedPath: string) => {
    setState((prev) => {
      const cur = prev.entries[prev.index];
      if (cur.target.path === resolvedPath) return prev;
      const entries = [...prev.entries];
      entries[prev.index] = {
        ...cur,
        target: { ...cur.target, path: resolvedPath },
      };
      return { ...prev, entries };
    });
  }, []);

  const refresh = useCallback(() => {
    setState((prev) => ({ ...prev, revision: prev.revision + 1 }));
  }, []);

  return {
    current,
    revision: state.revision,
    canBack: state.index > 0,
    canForward: state.index + 1 < state.entries.length,
    navigate,
    back,
    forward,
    setMode,
    setViewport,
    saveScroll,
    replacePath,
    refresh,
  };
}
