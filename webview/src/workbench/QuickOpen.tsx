import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FileIcon } from "../panels/FileIcon";
import type { FileView } from "../panels/CodeView";
import { fileBasename, type EditorTab, type FileRootDescriptor } from "./model";

export interface QuickOpenProps {
  wsId: string;
  roots: FileRootDescriptor[];
  activeRoot: FileRootDescriptor | null;
  rootsApiSupported: boolean;
  recentTabs: EditorTab[];
  knownFilesByRoot: React.RefObject<Map<string, Set<string>>>;
  onClose: () => void;
  onSelect: (params: {
    root: FileRootDescriptor;
    relPath: string;
    line?: number;
    endLine?: number;
    pin: boolean;
  }) => void;
}

interface IndexedItem {
  root: FileRootDescriptor;
  relPath: string;
  name: string;
  dir: string;
  lowerPath: string;
  lowerName: string;
}

function parseQuery(raw: string): { text: string; line?: number; endLine?: number } {
  const trimmed = raw.trim();
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (!match) return { text: trimmed };
  const line = Number(match[2]) || undefined;
  const endLine = Number(match[3]) || undefined;
  return {
    text: match[1].trim(),
    line,
    ...(endLine && line && endLine > line ? { endLine } : {}),
  };
}

function fuzzyScore(needle: string, target: string): number {
  if (!needle) return 0;
  const idx = target.indexOf(needle);
  if (idx >= 0) {
    const bonus = idx === 0 ? 120 : target[idx - 1] === "/" || target[idx - 1] === "." ? 90 : 60;
    return bonus - idx * 0.25 - target.length * 0.05;
  }
  let ni = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < target.length && ni < needle.length; ti++) {
    if (target[ti] === needle[ni]) {
      streak++;
      const boundary =
        ti === 0 ||
        target[ti - 1] === "/" ||
        target[ti - 1] === "." ||
        target[ti - 1] === "-" ||
        target[ti - 1] === "_";
      score += 10 + streak * 4 + (boundary ? 12 : 0);
      ni++;
    } else {
      streak = 0;
    }
  }
  return ni === needle.length ? score - target.length * 0.05 : -Infinity;
}

export function QuickOpen({
  wsId,
  roots,
  activeRoot,
  rootsApiSupported,
  recentTabs,
  knownFilesByRoot,
  onClose,
  onSelect,
}: QuickOpenProps) {
  const targetRoot = activeRoot ?? roots[0] ?? null;
  const checkoutKey = targetRoot ? `${wsId}:${targetRoot.id}:${targetRoot.path}` : "";
  const [query, setQuery] = useState("");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [indexedState, setIndexedState] = useState<{
    key: string;
    files: string[];
    loading: boolean;
    truncated: boolean;
    fallbackMode: boolean;
  }>({
    key: "",
    files: [],
    loading: true,
    truncated: false,
    fallbackMode: false,
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const selectedRef = useRef(false);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      if (!selectedRef.current && previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    if (!targetRoot || !checkoutKey) {
      setIndexedState({
        key: "",
        files: [],
        loading: false,
        truncated: false,
        fallbackMode: false,
      });
      return;
    }
    let cancelled = false;
    setIndexedState((prev) =>
      prev.key === checkoutKey
        ? { ...prev, loading: true }
        : { key: checkoutKey, files: [], loading: true, truncated: false, fallbackMode: false },
    );

    const loadFallback = async () => {
      const known = new Set<string>(knownFilesByRoot.current.get(targetRoot.id) ?? []);
      try {
        const res = await fetch(
          `api/file?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(targetRoot.path)}`,
        );
        if (res.ok) {
          const body = (await res.json()) as FileView;
          if (body.kind === "dir") {
            for (const e of body.entries) {
              if (!e.dir && e.name !== ".git") known.add(e.name);
            }
          }
        }
      } catch {
        // Use whatever Explorer has already loaded.
      }
      if (!cancelled) {
        setIndexedState({
          key: checkoutKey,
          files: [...known].sort((a, b) => a.localeCompare(b)),
          loading: false,
          truncated: false,
          fallbackMode: true,
        });
      }
    };

    if (!rootsApiSupported) {
      void loadFallback();
      return () => {
        cancelled = true;
      };
    }

    fetch(`api/files/list?ws=${encodeURIComponent(wsId)}&root=${encodeURIComponent(targetRoot.id)}`)
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          await loadFallback();
          return;
        }
        const body = (await res.json()) as { files?: string[]; truncated?: boolean };
        if (cancelled) return;
        if (!Array.isArray(body.files)) {
          await loadFallback();
          return;
        }
        setIndexedState({
          key: checkoutKey,
          files: body.files,
          loading: false,
          truncated: Boolean(body.truncated),
          fallbackMode: false,
        });
      })
      .catch(() => {
        if (!cancelled) void loadFallback();
      });

    return () => {
      cancelled = true;
    };
  }, [wsId, targetRoot, checkoutKey, rootsApiSupported, knownFilesByRoot]);

  const isCurrent = Boolean(checkoutKey) && indexedState.key === checkoutKey;
  const files = useMemo(
    () => (isCurrent ? indexedState.files : []),
    [isCurrent, indexedState.files],
  );
  const loading = Boolean(checkoutKey) && (!isCurrent || indexedState.loading);
  const truncated = isCurrent && indexedState.truncated;
  const fallbackMode = isCurrent && indexedState.fallbackMode;

  const recentSet = useMemo(() => {
    const map = new Map<string, number>();
    recentTabs.forEach((t, idx) => {
      if (targetRoot && t.document.rootId === targetRoot.id) {
        map.set(t.document.path, recentTabs.length - idx);
      }
    });
    return map;
  }, [recentTabs, targetRoot]);

  const indexed = useMemo<IndexedItem[]>(() => {
    if (!targetRoot) return [];
    return files.map((relPath) => {
      const cut = relPath.lastIndexOf("/");
      const name = cut < 0 ? relPath : relPath.slice(cut + 1);
      const dir = cut < 0 ? "" : relPath.slice(0, cut);
      return {
        root: targetRoot,
        relPath,
        name,
        dir,
        lowerPath: relPath.toLowerCase(),
        lowerName: name.toLowerCase(),
      };
    });
  }, [files, targetRoot]);

  const parsed = useMemo(() => parseQuery(query), [query]);

  const matches = useMemo(() => {
    const needle = parsed.text.toLowerCase();
    if (!needle) {
      // Show recently opened files first, then first files alphabetically.
      return [...indexed]
        .sort((a, b) => (recentSet.get(b.relPath) ?? 0) - (recentSet.get(a.relPath) ?? 0))
        .slice(0, 80);
    }
    const scored: Array<{ item: IndexedItem; score: number }> = [];
    for (const item of indexed) {
      const nameScore = fuzzyScore(needle, item.lowerName);
      const pathScore = fuzzyScore(needle, item.lowerPath);
      const best = Math.max(nameScore + 40, pathScore);
      if (best > -Infinity) {
        const recentBoost = (recentSet.get(item.relPath) ?? 0) * 5;
        scored.push({ item, score: best + recentBoost });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.item.relPath.localeCompare(b.item.relPath));
    return scored.slice(0, 80).map((s) => s.item);
  }, [indexed, parsed.text, recentSet]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [query, checkoutKey]);

  useEffect(() => {
    if (loading) return;
    const item = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[highlightIdx];
    item?.scrollIntoView?.({ block: "nearest" });
  }, [highlightIdx, loading]);

  const choose = (item: IndexedItem | undefined, pin: boolean) => {
    if (!item || loading || !isCurrent) return;
    selectedRef.current = true;
    onSelect({
      root: item.root,
      relPath: item.relPath,
      line: parsed.line,
      endLine: parsed.endLine,
      pin,
    });
    onClose();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!loading) setHighlightIdx((i) => Math.min(Math.max(0, matches.length - 1), i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!loading) setHighlightIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (loading || !isCurrent) return;
      choose(matches[highlightIdx], e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="quick-open-overlay" onClick={onClose}>
      <div
        className="quick-open-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Quick Open"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="quick-open-input-row">
          <input
            ref={inputRef}
            type="text"
            className="quick-open-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              targetRoot
                ? `Open file in ${fileBasename(targetRoot.path)}… (supports file.ts:117)`
                : "Open file…"
            }
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="quick-open-kbd">⌘P</kbd>
        </div>

        <div className="quick-open-list" ref={listRef} role="listbox" aria-label="Matching files">
          {loading && <div className="file-note">Indexing files…</div>}
          {!loading && matches.length === 0 && <div className="file-note">No matching files</div>}
          {!loading &&
            matches.map((item, idx) => (
              <button
                key={item.relPath}
                type="button"
                role="option"
                aria-selected={idx === highlightIdx}
                className={`quick-open-item${idx === highlightIdx ? " active" : ""}`}
                onMouseEnter={() => setHighlightIdx(idx)}
                onClick={(e) => choose(item, e.shiftKey)}
              >
                <FileIcon name={item.name} />
                <span className="quick-open-name">{item.name}</span>
                {item.dir && <span className="quick-open-dir">{item.dir}</span>}
                {parsed.line && idx === highlightIdx && (
                  <span className="quick-open-line">:{parsed.line}</span>
                )}
              </button>
            ))}
        </div>

        <div className="quick-open-foot">
          <span>↑↓ Navigate · Enter Open · Shift+Enter Pin · Esc Close</span>
          {truncated && <span className="quick-open-warn">Index truncated</span>}
          {fallbackMode && <span className="quick-open-warn">Loaded folders only</span>}
        </div>
      </div>
    </div>
  );
}
