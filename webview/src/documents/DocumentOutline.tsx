import { useEffect, useRef } from "react";

export interface DocumentHeading {
  slug: string;
  domId: string;
  level: number;
  title: string;
}

export function DocumentOutlineList({
  headings,
  activeSlug,
  onSelect,
}: {
  headings: readonly DocumentHeading[];
  activeSlug: string | null;
  onSelect: (heading: DocumentHeading) => void;
}) {
  const minLevel = headings.reduce((min, h) => Math.min(min, h.level), 6);
  return (
    <nav className="md-outline-nav" aria-label="Document outline">
      <div className="md-outline-title">On this page</div>
      <ul className="md-outline-list">
        {headings.map((h) => {
          const depth = Math.max(0, h.level - minLevel);
          const active = h.slug === activeSlug;
          return (
            <li key={h.domId} className="md-outline-item">
              <button
                type="button"
                className={`md-outline-btn${active ? " is-active" : ""}`}
                style={{ paddingLeft: 10 + depth * 12 }}
                aria-current={active ? "location" : undefined}
                onClick={() => onSelect(h)}
              >
                <span className="clip">{h.title}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function DocumentOutlinePopover({
  headings,
  activeSlug,
  onSelect,
  onClose,
}: {
  headings: readonly DocumentHeading[];
  activeSlug: string | null;
  onSelect: (heading: DocumentHeading) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="md-outline-popover" role="dialog" aria-label="Outline">
      <DocumentOutlineList
        headings={headings}
        activeSlug={activeSlug}
        onSelect={(h) => {
          onSelect(h);
          onClose();
        }}
      />
    </div>
  );
}
