import { PICK_KIND_LABEL, type PickItem } from "./multiSelect";

export function SelectionBar({
  picks,
  trayOpen,
  onToggleTray,
  onRemove,
  onMove,
  onClear,
  onExit,
  onAttach,
  onSendNow,
  canSend,
  sendLabel = "直接发送",
}: {
  picks: PickItem[];
  trayOpen: boolean;
  onToggleTray: () => void;
  onRemove: (key: string) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onClear: () => void;
  onExit: () => void;
  onAttach: () => void;
  onSendNow: () => void;
  canSend: boolean;
  sendLabel?: string;
}) {
  const count = picks.length;
  return (
    <div className="pick-shell" role="region" aria-label="选择模式操作栏">
      {trayOpen && count > 0 && (
        <div className="pick-tray" role="region" aria-label="已选内容列表">
          <div className="pick-tray-head">
            <span className="pick-tray-title">已选 {count} 项</span>
            <button type="button" className="pick-tray-close" onClick={onToggleTray}>
              收起
            </button>
          </div>
          <div className="pick-tray-list">
            {picks.map((pick, i) => (
              <div key={pick.key} className="pick-tray-item">
                <span className="pick-order-badge">{i + 1}</span>
                <div className="pick-tray-body">
                  <span className="pick-tray-meta">
                    {pick.author} · {PICK_KIND_LABEL[pick.kind]}
                  </span>
                  <span className="pick-tray-preview" title={pick.preview}>
                    {pick.preview}
                  </span>
                </div>
                <div className="pick-tray-actions">
                  <button
                    type="button"
                    className="pick-tray-btn"
                    title="上移"
                    aria-label={`上移第 ${i + 1} 项`}
                    disabled={i === 0}
                    onClick={() => onMove(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="pick-tray-btn"
                    title="下移"
                    aria-label={`下移第 ${i + 1} 项`}
                    disabled={i === count - 1}
                    onClick={() => onMove(i, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="pick-tray-btn pick-tray-btn-remove"
                    title="移除"
                    aria-label={`移除第 ${i + 1} 项`}
                    onClick={() => onRemove(pick.key)}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="pick-bar">
        <div className="pick-bar-top">
          <button
            type="button"
            className={`pick-count-btn${count > 0 ? " has-picks" : ""}`}
            aria-expanded={count > 0 ? trayOpen : false}
            disabled={count === 0}
            onClick={onToggleTray}
          >
            {count > 0 ? (
              <>
                <span className="pick-count-num">已选 {count} 项</span>
                <span className="pick-count-caret" aria-hidden="true">
                  {trayOpen ? "▾" : "▴"}
                </span>
              </>
            ) : (
              <span className="pick-count-hint">轻触消息内容选择</span>
            )}
          </button>
          <div className="pick-bar-secondary">
            <button
              type="button"
              className="pick-btn pick-btn-ghost"
              disabled={count === 0}
              onClick={onClear}
            >
              清空
            </button>
            <button type="button" className="pick-btn pick-btn-ghost" onClick={onExit}>
              退出
            </button>
          </div>
        </div>

        <div className="pick-bar-primary">
          <button
            type="button"
            className="pick-btn pick-btn-attach"
            disabled={count === 0}
            onClick={onAttach}
          >
            挂到草稿
          </button>
          <button
            type="button"
            className="pick-btn pick-btn-send"
            disabled={count === 0 || !canSend}
            onClick={onSendNow}
          >
            {sendLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AttachedPicksBar({
  picks,
  onRemove,
  onClear,
  onPickMore,
}: {
  picks: PickItem[];
  onRemove: (key: string) => void;
  onClear: () => void;
  onPickMore: () => void;
}) {
  if (picks.length === 0) return null;
  return (
    <div className="attached-picks-bar" role="region" aria-label="已挂到草稿的选择项">
      <div className="attached-picks-head">
        <span className="attached-picks-title">已选 {picks.length} 项</span>
        <div className="attached-picks-head-actions">
          <button type="button" className="attached-picks-action" onClick={onPickMore}>
            + 继续选择
          </button>
          <button type="button" className="attached-picks-action" onClick={onClear}>
            清空
          </button>
        </div>
      </div>
      <div className="attached-picks-list">
        {picks.map((pick, i) => (
          <div key={pick.key} className="attached-pick-chip">
            <span className="pick-order-badge">{i + 1}</span>
            <span className="attached-pick-text" title={`${pick.author}: ${pick.preview}`}>
              {pick.preview}
            </span>
            <button
              type="button"
              className="attached-pick-remove"
              title="移除"
              aria-label={`移除第 ${i + 1} 项`}
              onClick={() => onRemove(pick.key)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
