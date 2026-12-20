import type { ReactNode } from "react";

export interface SidebarShellProps {
  open: boolean;
  overlay: boolean;
  collapsed: boolean;
  width: number;
  children: ReactNode;
  // Shared persistent footer slot (UI Previews + SystemStatusPanel) owned by
  // the sidebar footer initiative.
  footer?: ReactNode;
}

export function SidebarShell({
  open,
  overlay,
  collapsed,
  width,
  children,
  footer,
}: SidebarShellProps) {
  const hidden = !overlay && collapsed;
  const classes = [
    "sidebar",
    open ? "sidebar-open" : "",
    overlay ? "sidebar-overlay-mode" : "",
    hidden ? "sidebar-collapsed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      style={hidden ? undefined : { width }}
      aria-hidden={hidden || undefined}
    >
      <div className="sidebar-content">{children}</div>
      {footer}
    </div>
  );
}
