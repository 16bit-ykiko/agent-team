import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useMemo,
} from "react";
import type { Message, Server } from "../state/useServer";
import { formatPicksMessage, recipientFor, type PickItem } from "../chat/multiSelect";
import { uploadRegionSnapshot } from "../chat/regionCapture";
import { installMacCtrlClipboard } from "../chat/clipboard";
import { installMacTextKeys } from "../chat/textKeys";
import { uploadImage } from "./imageUpload";

type Quote = Pick<Message, "id" | "agentId" | "from" | "content">;
type ContextItem =
  | { kind: "image"; id: number; file: File; preview: string }
  | { kind: "quote"; message: Quote }
  | { kind: "pick"; item: PickItem };
export interface AnnotationSend {
  picks: PickItem[];
  note?: string;
  recipientToken?: string;
  replacedPicks?: PickItem[];
}

export interface WorkspaceDraft {
  revision: number;
  textRevision: number;
  text: string;
  context: ContextItem[];
  uploading: boolean;
}

const empty: WorkspaceDraft = {
  revision: 0,
  textRevision: 0,
  text: "",
  context: [],
  uploading: false,
};

class Drafts {
  private entries = new Map<string, WorkspaceDraft>();
  private listeners = new Set<() => void>();
  private nextImageId = 0;
  private sending = new Set<string>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isSending() {
    return this.sending.size > 0;
  }

  hasPendingWork() {
    return (
      this.isSending() ||
      [...this.entries.values()].some(
        (d) => d.text.length > 0 || d.context.length > 0 || d.uploading,
      )
    );
  }

  get(id: string) {
    return this.entries.get(id) ?? empty;
  }

  update(id: string, patch: Partial<Pick<WorkspaceDraft, "text" | "context" | "uploading">>) {
    const draft = this.get(id);
    const revision = draft.revision + 1;
    const next = {
      ...draft,
      ...patch,
      revision,
      textRevision: patch.text === undefined ? draft.textRevision : revision,
    };
    this.entries.set(id, next);
    if (patch.context)
      for (const item of draft.context) {
        if (item.kind === "image" && !patch.context.includes(item))
          URL.revokeObjectURL(item.preview);
        if (
          item.kind === "pick" &&
          item.item.region?.previewUrl &&
          !patch.context.some((c) => c.kind === "pick" && c.item === item.item)
        ) {
          URL.revokeObjectURL(item.item.region.previewUrl);
        }
      }
    for (const listener of this.listeners) listener();
  }

  addImages(id: string, files: File[]) {
    if (!this.listeners.size) return;
    const images = files
      .filter((file) => file.type.startsWith("image/"))
      .map((file) => ({
        kind: "image" as const,
        id: ++this.nextImageId,
        file,
        preview: URL.createObjectURL(file),
      }));
    if (images.length) this.update(id, { context: [...this.get(id).context, ...images] });
  }

  prune(ids: Set<string>) {
    for (const [id, draft] of this.entries) {
      if (ids.has(id)) continue;
      for (const item of draft.context) {
        if (item.kind === "image") URL.revokeObjectURL(item.preview);
        if (item.kind === "pick" && item.item.region?.previewUrl)
          URL.revokeObjectURL(item.item.region.previewUrl);
      }
      this.entries.delete(id);
    }
  }

  async send(
    id: string,
    sendMessage: Server["sendMessage"],
    selection?: PickItem[] | AnnotationSend,
    defaultRecipientToken?: string,
  ) {
    if (this.sending.has(id)) return false;
    const { revision, text, context } = this.get(id);
    const attached = attachments(context);
    const isDirect = selection !== undefined;
    const directPicks = Array.isArray(selection) ? selection : selection?.picks;
    const directNote = Array.isArray(selection) ? "" : (selection?.note ?? "");
    const recipientToken =
      (!Array.isArray(selection) ? selection?.recipientToken : undefined) ?? defaultRecipientToken;
    const pendingImages = isDirect ? [] : attached.pendingImages;
    const quotedMsg = isDirect ? undefined : attached.quotedMsg;
    const picks = directPicks ?? attached.attachedPicks;
    const regionFiles = picks.flatMap((pick) => (pick.region?.file ? [pick.region.file] : []));
    const hasRegionDump = picks.some((pick) => Boolean(pick.region?.dump));
    const noteText = isDirect ? directNote.trim() : text.trim();
    const initialContent = picks.length
      ? formatPicksMessage(picks, noteText, recipientToken)
      : noteText;
    if (!initialContent && !pendingImages.length && !regionFiles.length) return false;
    const sentImageIds = new Set(pendingImages.map((image) => image.id));
    const sentPickKeys = new Set(picks.map((pick) => pick.key));
    const originalPicks = new Set([...attached.attachedPicks, ...picks]);
    const replacedPicks = new Set(
      !Array.isArray(selection) && selection?.replacedPicks ? selection.replacedPicks : [],
    );
    this.sending.add(id);
    try {
      let images;
      let snapshotPath: string | null = null;
      const uploadTasks: Array<{ file: File; preserveLossless: boolean }> = [
        ...pendingImages.map(({ file }) => ({ file, preserveLossless: false })),
        ...regionFiles.map((file) => ({ file, preserveLossless: true })),
      ];
      if (uploadTasks.length || hasRegionDump) {
        this.update(id, { uploading: true });
        try {
          const [uploadedImages, dumpedPath] = await Promise.all([
            uploadTasks.length
              ? Promise.all(
                  uploadTasks.map(({ file, preserveLossless }) =>
                    uploadImage(file, { preserveLossless }),
                  ),
                )
              : Promise.resolve(undefined),
            hasRegionDump ? uploadRegionSnapshot(picks) : Promise.resolve(null),
          ]);
          images = uploadedImages;
          snapshotPath = dumpedPath;
        } catch (e) {
          alert("Image upload failed: " + (e instanceof Error ? e.message : String(e)));
          return false;
        } finally {
          if (this.entries.has(id)) this.update(id, { uploading: false });
        }
        if (!this.entries.has(id)) return false;
      }
      const content =
        picks.length && snapshotPath
          ? formatPicksMessage(picks, noteText, recipientToken, snapshotPath)
          : initialContent;
      const sent = await sendMessage(
        id,
        content,
        undefined,
        images,
        quotedMsg
          ? { messageId: quotedMsg.id, agentId: quotedMsg.agentId, content: quotedMsg.content }
          : undefined,
      );
      if (!sent || !this.entries.has(id)) return sent;
      const current = this.get(id);
      this.update(id, {
        ...(!isDirect && current.textRevision <= revision ? { text: "" } : {}),
        context: current.context.filter((item) => {
          switch (item.kind) {
            case "image":
              return !sentImageIds.has(item.id);
            case "pick":
              return (
                (!sentPickKeys.has(item.item.key) || !originalPicks.has(item.item)) &&
                !replacedPicks.has(item.item)
              );
            case "quote":
              return item.message !== quotedMsg;
          }
        }),
      });
      return true;
    } finally {
      this.sending.delete(id);
    }
  }
}

function attachments(context: ContextItem[]) {
  return {
    pendingImages: context.filter((item) => item.kind === "image"),
    attachedPicks: context.filter((item) => item.kind === "pick").map((item) => item.item),
    quotedMsg: context.find((item) => item.kind === "quote")?.message,
  };
}

export type ComposerState = ReturnType<typeof useComposer>;
export function useComposer(
  activeWsId: string | null,
  { workspaces, sendMessage }: Server,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
) {
  const composingRef = useRef(false);
  const [drafts] = useState(() => new Drafts());
  const id = activeWsId ?? "";
  const context = useSyncExternalStore(drafts.subscribe, () => drafts.get(id).context);
  const live = useRef(new Set<string>());
  useLayoutEffect(() => {
    live.current = new Set(workspaces.map((w) => w.id));
    drafts.prune(live.current);
  }, [drafts, workspaces]);
  useLayoutEffect(() => () => drafts.prune(new Set()), [drafts]);

  const addImages = useCallback(
    (files: File[]) => {
      if (live.current.has(id)) drafts.addImages(id, files);
    },
    [drafts, id],
  );
  useLayoutEffect(
    () => installMacCtrlClipboard(() => textareaRef.current, addImages),
    [textareaRef, addImages],
  );
  useLayoutEffect(() => installMacTextKeys(), []);

  const handleQuote = useCallback(
    (msg: Message | null) => {
      const context = drafts.get(id).context.filter((item) => item.kind !== "quote");
      drafts.update(id, {
        context: msg
          ? [
              ...context,
              {
                kind: "quote",
                message: { id: msg.id, agentId: msg.agentId, content: msg.content, from: msg.from },
              },
            ]
          : context,
      });
    },
    [drafts, id],
  );
  const setPicks = useCallback(
    (picks: PickItem[]) => {
      drafts.update(id, {
        context: [
          ...drafts.get(id).context.filter((item) => item.kind !== "pick"),
          ...picks.map((item) => ({ kind: "pick" as const, item })),
        ],
      });
    },
    [drafts, id],
  );
  const removePendingImage = (imageId: number) =>
    drafts.update(id, {
      context: drafts
        .get(id)
        .context.filter((item) => item.kind !== "image" || item.id !== imageId),
    });

  const focus = useRef<{ id: string; caret: number } | null>(null);
  const insertText = useCallback(
    (wsId: string, text: string, caret = text.length) => {
      focus.current = { id: wsId, caret };
      drafts.update(wsId, { text });
    },
    [drafts],
  );
  const getText = useCallback((wsId: string) => drafts.get(wsId).text, [drafts]);
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  return {
    composingRef,
    drafts,
    id,
    focus,
    ...useMemo(() => attachments(context), [context]),
    handleQuote,
    removePendingImage,
    addImages,
    setPicks,
    getText,
    insertText,
    setText: (text: string, wsId = id) => {
      if (live.current.has(wsId)) drafts.update(wsId, { text });
    },
    send: (selection?: PickItem[] | AnnotationSend) => {
      const ws = workspacesRef.current.find((w) => w.id === id);
      const token = ws ? recipientFor(ws.agents, drafts.get(id).text).token : undefined;
      return drafts.send(id, sendMessage, selection, token);
    },
  };
}

export function autosizeTextarea(el: HTMLTextAreaElement) {
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  const minH = (cs && parseFloat(cs.minHeight)) || 33;
  const maxH = (cs && parseFloat(cs.maxHeight)) || 133;
  if (!el.value) {
    el.style.height = "";
    return;
  }
  el.style.height = `${minH}px`;
  el.style.height = `${Math.min(Math.max(el.scrollHeight, minH), maxH)}px`;
}

export function useDraft(
  { drafts, id, focus }: ComposerState,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(id));
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    autosizeTextarea(el);
    if (focus.current?.id === id) {
      const { caret } = focus.current;
      focus.current = null;
      el.focus();
      el.setSelectionRange(caret, caret);
    }
  }, [id, draft.textRevision, draft.text, textareaRef, focus]);

  return draft;
}
