import type { Objective, ObjectiveStatus } from "../state/useServer";
import { areaCounts, type BoardFilter } from "./board";
import { STATUSES, STATUS_LABEL } from "./boardShared";
import { FilterChip } from "./parts";

export function BoardNav({
  objectives,
  filter,
  counts,
  inView,
  archivedCount,
  projectArchived,
  onSelectArea,
  onToggleStatus,
  onToggleArchiveFilter,
  onArchive,
  onDelete,
}: {
  objectives: Objective[];
  filter: BoardFilter;
  counts: Record<ObjectiveStatus, number>;
  inView: number;
  archivedCount: number;
  projectArchived: boolean;
  onSelectArea: (area: string | null) => void;
  onToggleStatus: (status: ObjectiveStatus) => void;
  onToggleArchiveFilter: () => void;
  onArchive?: (archived: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <nav className="bp-nav" aria-label="Filters">
      <div className="bp-areas">
        <button
          className={`bp-area${filter.area === null ? " active" : ""}`}
          onClick={() => onSelectArea(null)}
        >
          <span className="bp-area-name">All areas</span>
          <span className="bp-count">{inView}</span>
        </button>
        {areaCounts(objectives, filter).map((a) => (
          <button
            key={a.area}
            className={`bp-area${filter.area === a.area ? " active" : ""}${a.count ? "" : " empty"}`}
            onClick={() => onSelectArea(a.area)}
          >
            <span className="bp-area-name">{a.area}</span>
            <span className="bp-count">{a.count}</span>
          </button>
        ))}
      </div>
      <div className="bp-filters">
        <div className="bp-statuses" role="group" aria-label="Status">
          {STATUSES.map((s) => (
            <FilterChip
              key={s}
              label={STATUS_LABEL[s]}
              count={counts[s]}
              pressed={!filter.archive && filter.statuses.includes(s)}
              disabled={filter.archive}
              onClick={() => onToggleStatus(s)}
            />
          ))}
          {archivedCount > 0 && (
            <FilterChip
              className="bp-archive-toggle"
              label="Archive"
              count={archivedCount}
              pressed={filter.archive}
              onClick={onToggleArchiveFilter}
            />
          )}
        </div>
      </div>
      {onArchive && (
        <button className="bp-archive" onClick={() => onArchive(!projectArchived)}>
          {projectArchived ? "Restore project" : "Archive project"}
        </button>
      )}
      <button className="bp-delete" onClick={onDelete}>
        Delete project
      </button>
    </nav>
  );
}
