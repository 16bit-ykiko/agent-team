import { useState, useRef, useEffect, type RefObject } from "react";
import { EffortSelect, effortOf } from "./EffortSelect";
import { ModelPicker, defaultModelId } from "./ModelPicker";
import type { AgentPreset, ModelOption, HostInfo } from "../state/useServer";
import { isImageAvatar } from "./avatar";

// Only dismiss on clicks that started on the backdrop itself (never after a
// drag out of an input or a click that first closes a nested popover).
function useOverlayDismiss(onClose: () => void, blocked = false) {
  const ignoreRef = useRef(false);
  return {
    onMouseDown: (e: React.MouseEvent) => {
      ignoreRef.current = e.target !== e.currentTarget || blocked;
    },
    onClick: (e: React.MouseEvent) => {
      const ignore = ignoreRef.current;
      ignoreRef.current = false;
      if (!ignore && e.target === e.currentTarget) onClose();
    },
  };
}

// Small modal confirmation used for destructive actions (purging archived
// workspaces). Enter confirms, Escape cancels.
export function ConfirmDialog({
  title,
  body,
  confirmLabel = "Confirm",
  danger = false,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  useDialogKeys(confirmRef, onClose);
  const overlay = useOverlayDismiss(onClose);
  return (
    <div className="dialog-overlay" {...overlay}>
      <div className="dialog dialog-confirm" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-title">{title}</div>
        <p className="dialog-body">{body}</p>
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={danger ? "btn-danger" : "btn-primary"}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// Focus moves into the dialog, and Escape closes it. Parents pass fresh
// closures on every render (each stream frame); re-running the effect would
// pull focus back. Capture phase, and marked handled: what is behind the
// dialog (the board, a side panel) must not take the same Escape as its own.
function useDialogKeys(focus: RefObject<HTMLElement | null>, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    focus.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [focus]);
}

export function AddAgentDialog({
  presets,
  models,
  accounts,
  onClose,
  onAdd,
}: {
  presets: AgentPreset[];
  models: ModelOption[];
  accounts: string[];
  onClose: () => void;
  onAdd: (
    name: string,
    model: string,
    avatar: string,
    color: string,
    account?: string,
    effort?: string,
  ) => void;
}) {
  const [selectedPreset, setSelectedPreset] = useState(0);
  const [model, setModel] = useState(() => defaultModelId(models));
  const [modelOpen, setModelOpen] = useState(false);
  // "" for the model's default; kept across models that have the level.
  const [effort, setEffort] = useState("");
  const chooseModel = (next: string) => {
    setModel(next);
    if (!effortOf(models, next).levels.includes(effort)) setEffort("");
  };
  const [customName, setCustomName] = useState("");
  const [account, setAccount] = useState("");

  const preset = presets[selectedPreset];
  // Accounts are Claude logins; another backend's agent runs on its own.
  const onAccount = models.find((m) => m.id === model)?.backend === "claude";
  const finalName = customName || preset?.name || "Agent";
  const nameRef = useRef<HTMLInputElement>(null);
  useDialogKeys(nameRef, () => (modelOpen ? setModelOpen(false) : onClose()));
  const overlay = useOverlayDismiss(onClose, modelOpen);

  return (
    <div className="dialog-overlay" {...overlay}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-title">Add Agent</div>

        <div className="preset-grid">
          {presets.map((p, i) => (
            <div
              key={p.name}
              className={`preset-item ${i === selectedPreset ? "selected" : ""}`}
              onClick={() => {
                setSelectedPreset(i);
                setCustomName("");
              }}
            >
              <div
                className="agent-avatar"
                style={{
                  width: 36,
                  height: 36,
                  background: isImageAvatar(p.avatar) ? "transparent" : p.color,
                  fontSize: 18,
                }}
              >
                {isImageAvatar(p.avatar) ? (
                  <img
                    src={p.avatar}
                    alt={p.name}
                    style={{ width: 36, height: 36, borderRadius: "50%", objectFit: "cover" }}
                  />
                ) : (
                  p.avatar
                )}
              </div>
              <span>{p.name}</span>
            </div>
          ))}
        </div>

        <label className="dialog-field">
          <span>Name (or use preset)</span>
          <input
            ref={nameRef}
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            placeholder={preset?.name}
          />
        </label>

        <div className="dialog-field">
          <span>Model</span>
          <ModelPicker
            models={models}
            value={model}
            open={modelOpen}
            onOpenChange={setModelOpen}
            onChange={chooseModel}
          />
        </div>

        {effortOf(models, model).levels.length > 0 && (
          <label className="dialog-field">
            <span>Effort</span>
            <EffortSelect
              {...effortOf(models, model)}
              value={effort}
              onChange={setEffort}
              label="Reasoning effort"
              fresh
            />
          </label>
        )}

        {accounts.length > 0 && onAccount && (
          <label className="dialog-field">
            <span>Account</span>
            <select value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">local (default)</option>
              {accounts.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              onAdd(
                finalName,
                model,
                preset?.avatar ?? "🤖",
                preset?.color ?? "#888",
                (onAccount && account) || undefined,
                effort || undefined,
              );
              onClose();
            }}
          >
            Add
          </button>
        </div>
      </div>
    </div>
  );
}

// A workspace is just a name plus a directory, a session of that folder's
// project (the server brings the project and its lead the first time). The
// path field completes directories live against the server (shell-style
// tab completion).
export function CreateWorkspaceDialog({
  hosts,
  onClose,
  onCreate,
  onListDirs,
  dirSuggestions,
  initialPath,
  projectFolders = [],
}: {
  hosts: HostInfo[];
  onClose: () => void;
  onCreate: (name: string, path: string, hostId?: string, projectName?: string) => void;
  onListDirs: (prefix: string) => void;
  dirSuggestions: { prefix: string; dirs: string[] };
  initialPath?: string;
  // Where the projects work (their repositories and worktrees): a folder
  // outside them all starts a project, which can be named here.
  projectFolders?: string[];
}) {
  const [name, setName] = useState("");
  const [projectName, setProjectName] = useState("");
  const [dirPath, setDirPath] = useState(initialPath ?? "~/");
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [index, setSuggestIdx] = useState(0);
  const [hostId, setHostId] = useState(hosts[0]?.id ?? "local");
  const nameRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    nameRef.current?.focus();
    return () => {
      clearTimeout(debounceRef.current);
      clearTimeout(blurTimerRef.current);
    };
  }, []);

  const requestDirs = (value: string) => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => onListDirs(value), 120);
  };

  // The server echoes the prefix, so stale replies for older input are ignored.
  const suggestions = dirSuggestions.prefix === dirPath ? dirSuggestions.dirs : [];

  const suggestIdx = Math.min(index, Math.max(0, suggestions.length - 1));
  const handlePathChange = (value: string) => {
    setDirPath(value);
    setSuggestOpen(true);
    setSuggestIdx(0);
    requestDirs(value);
  };

  const pickSuggestion = (dir: string) => {
    setDirPath(dir);
    setSuggestIdx(0);
    requestDirs(dir);
  };

  const handlePathKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (!suggestOpen || suggestions.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSuggestIdx((suggestIdx + 1) % suggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSuggestIdx((suggestIdx - 1 + suggestions.length) % suggestions.length);
    } else if (e.key === "Tab" || e.key === "Enter") {
      e.preventDefault();
      const dir = suggestions[suggestIdx];
      if (dir) pickSuggestion(dir);
    } else if (e.key === "Escape") {
      setSuggestOpen(false);
    }
  };

  // Escape folds the suggestions first, then closes.
  useDialogKeys(nameRef, () =>
    suggestOpen && suggestions.length > 0 ? setSuggestOpen(false) : onClose(),
  );
  const overlay = useOverlayDismiss(onClose);

  const canSubmit = dirPath.trim().length > 0;
  const defaultName = dirPath.split("/").filter(Boolean).pop() ?? "";
  const folder = dirPath.trim().replace(/\/+$/, "");
  const newProject =
    defaultName !== "" &&
    defaultName !== "~" &&
    !projectFolders.some((f) => folder === f || folder.startsWith(`${f}/`));

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const finalName = (name.trim() || defaultName || "workspace").trim();
    const project = newProject ? projectName.trim() : "";
    onCreate(finalName, dirPath.trim(), hostId || undefined, project || undefined);
    onClose();
  };

  return (
    <div className="dialog-overlay" {...overlay}>
      <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="dialog-title">New Workspace</div>
        <label className="dialog-field">
          <span>Name</span>
          <input
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={defaultName || "Workspace name..."}
          />
        </label>
        <label className="dialog-field path-field">
          <span>Path</span>
          <input
            value={dirPath}
            onChange={(e) => handlePathChange(e.target.value)}
            onKeyDown={handlePathKeyDown}
            onFocus={() => {
              clearTimeout(blurTimerRef.current);
              setSuggestOpen(true);
              requestDirs(dirPath);
            }}
            onBlur={() => {
              // Tapping/clicking anywhere else closes the list — the only way
              // to dismiss on mobile, where there is no Esc. Delayed so a
              // click that lands past the list (e.g. on Create after the
              // list shrinks) completes before the layout shifts. Picking a
              // suggestion never blurs: items preventDefault on mousedown.
              blurTimerRef.current = setTimeout(() => setSuggestOpen(false), 150);
            }}
            placeholder="~/workspace/..."
            autoComplete="off"
            spellCheck={false}
          />
          {suggestOpen && suggestions.length > 0 && (
            <div className="dir-suggest">
              {suggestions.map((dir, i) => (
                <div
                  key={dir}
                  className={`dir-suggest-item ${i === suggestIdx ? "active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickSuggestion(dir);
                  }}
                >
                  {dir}
                </div>
              ))}
            </div>
          )}
        </label>
        {newProject && (
          <label className="dialog-field">
            <span>Project</span>
            <input
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder={defaultName}
            />
          </label>
        )}
        {hosts.length > 1 && (
          <label className="dialog-field">
            <span>Host</span>
            <select value={hostId} onChange={(e) => setHostId(e.target.value)}>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={!canSubmit}>
            Create
          </button>
        </div>
      </form>
    </div>
  );
}
