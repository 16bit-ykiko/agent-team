import { useState, useEffect, useCallback } from "react";
import type { Server } from "../state/useServer";

export function useHistorySearch(
  { searchServer, searchResults, connected, workspaces }: Server,
  activeWsId: string | null,
  onSelectWorkspace: (id: string) => void,
) {
  const [searchQuery, setSearchQuery] = useState("");
  // Search runs server-side over the full message history — the client only
  // holds lazily-loaded windows, so local filtering missed almost everything.
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q || !connected) return;
    const t = setTimeout(() => searchServer(q), 200);
    return () => clearTimeout(t);
  }, [searchQuery, searchServer, connected]);
  // null = query in flight (debounce or awaiting the server echo).
  const searchHits = searchResults.query === searchQuery.trim() ? searchResults.hits : null;

  // A search hit to scroll to once its message is loaded; older pages are
  // fetched until it is (the loaded window must stay contiguous).
  const [pendingJump, setPendingJump] = useState<{
    wsId: string;
    msgId: string;
    pages: number;
    waitForPage?: number;
  } | null>(null);
  const jumpToMessage = useCallback(
    (wsId: string, msgId: string) => {
      onSelectWorkspace(wsId);
      setSearchQuery("");
      const cached = workspaces.find((w) => w.id === wsId);
      setPendingJump({
        wsId,
        msgId,
        pages: 0,
        waitForPage:
          wsId !== activeWsId && cached?.messagesLoaded ? (cached.latestPageTick ?? 0) : undefined,
      });
    },
    [activeWsId, workspaces, onSelectWorkspace],
  );

  return { searchQuery, setSearchQuery, searchHits, pendingJump, setPendingJump, jumpToMessage };
}
