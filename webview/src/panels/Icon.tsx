export const ICONS = {
  board: "M2.5 3h11v10h-11zM6 3v6M10 3v4",
  files: "M4 2.5h5l3 3v8H4zM9 2.5v3h3",
  maximize: "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10",
  restore: "M6 2.5V6H2.5M10 2.5V6h3.5M10 13.5V10h3.5M6 13.5V10H2.5",
  pin: "M2.5 3.5h11v9h-11zM10 3.5v9",
  close: "M4 4l8 8M12 4l-8 8",
  clear: "M13 8a5 5 0 1 1-1.6-3.7M13 2.8v2.7h-2.7",
  reload: "M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3",
  up: "M8 13V3M4 7l4-4 4 4",
  send: "M8 13V3M3.5 7.5 8 3l4.5 4.5",
  queue: "M2.5 8h8.5M7.5 4.5 11 8l-3.5 3.5M13.5 3.5v9",
  stop: "M4 4h8v8H4z",
  stopAll: "M3 6h6v6H3zM6.5 3.5H13V10",
  changes: "M3.5 6h9M8 2v8M3.5 13.5h9",
  play: "M5 3.5v9l7.5-4.5z",
  plus: "M8 3.5v9M3.5 8h9",
  minus: "M3.5 8h9",
  snapshot: "M6 2.5v11M10 2.5v11M2.5 6h11M2.5 10h11",
  checklist: "M2.5 2.5h11v11h-11zM5.2 8.2l2 2 3.8-4.2",
  pen: "M3 13.5h10M10.5 2.5l3 3-6.5 6.5H4v-3z",
  box: "M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4",
  menu: "M2.5 4h11M2.5 8h11M2.5 12h11",
  folder: "M2.5 4.5h4l1.5 1.5h5.5v6.5h-11z",
  branch:
    "M5 3.5v9M5 3.5a1.5 1.5 0 1 0 0 .01M11 5.5a1.5 1.5 0 1 0 0 .01M5 12.5a1.5 1.5 0 1 0 0 .01M11 7c0 2-1.5 3-6 3",
  chevron: "M6 4l4 4-4 4",
  chevronDown: "M4 6l4 4 4-4",
  chevronUp: "M4 10l4-4 4 4",
  chevronLeft: "M10 4L6 8l4 4",
  undo: "M4 7h6.5a3 3 0 1 1 0 6H8M6.5 4.5 4 7l2.5 2.5",
  trash: "M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5",
  preview: "M2.5 3.5h11v9h-11zM2.5 6.5h11M5 5h.01M7.5 5h.01",
  mic: "M8 2a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0V4a2 2 0 0 1 2-2zM4.5 7.5a3.5 3.5 0 0 0 7 0M8 11v3M6 14h4",
  check: "M3 8.5l3.2 3.2L13 4.5",
  outline: "M2.5 4h11M2.5 8h8M2.5 12h10",
  more: "M3.7 8a.5.5 0 1 0 1 0 .5.5 0 1 0-1 0M7.5 8a.5.5 0 1 0 1 0 .5.5 0 1 0-1 0M11.3 8a.5.5 0 1 0 1 0 .5.5 0 1 0-1 0",
  external: "M6.5 3.5H3.5v9h9v-3M9.5 2.5h4v4M13.5 2.5 7 9",
  sessions: "M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.4 10.4l3.1 3.1",
  collapseAll: "M4 5.5l4-3 4 3M4 10.5l4 3 4-3",
  split: "M2.5 3h11v10h-11zM8 3v10",
  sidebarLeft: "M2.5 3h11v10h-11zM6 3v10",
  layoutEditor: "M2.5 3h11v10h-11zM5 6.5h6M5 9.5h4",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <path d={ICONS[name]} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
