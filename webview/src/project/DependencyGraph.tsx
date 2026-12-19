import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Objective } from "../state/useServer";
import { InlineMd } from "../chat/markdown";
import { layout, reach, stage, type Relations } from "./board";
import { STATUS_LABEL, reveal } from "./boardShared";

type Edge = { from: string; to: string; d: string };

// Columns left to right by depth of prerequisites, rows ordered to keep
// connected objectives close; edges from each prerequisite to what needs
// it. Selecting or hovering an objective lights up everything it waits on
// and everything waiting on it; those edges are drawn over the nodes.
export function DependencyGraph({
  objectives,
  rel,
  selected,
  onSelect,
}: {
  objectives: Objective[];
  rel: Map<string, Relations>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const { columns, independent } = useMemo(() => layout(objectives), [objectives]);
  const shownIds = useMemo(() => new Set(objectives.map((o) => o.id)), [objectives]);
  const [focus, setFocus] = useState<string | null>(null);
  const candidate = focus ?? selected;
  const lit = candidate && shownIds.has(candidate) ? candidate : null;
  const up = useMemo(() => (lit ? reach(objectives, lit, "up") : null), [objectives, lit]);
  const down = useMemo(() => (lit ? reach(objectives, lit, "down") : null), [objectives, lit]);
  const boxRef = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const [edges, setEdges] = useState<Edge[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const measure = () => {
      const box = boxRef.current;
      if (!box) return;
      const origin = box.getBoundingClientRect();
      const at = (id: string) => nodes.current.get(id)?.getBoundingClientRect();
      const next: Edge[] = [];
      for (const o of objectives) {
        for (const dep of o.dependsOn) {
          if (!shownIds.has(dep)) continue;
          const a = at(dep);
          const b = at(o.id);
          if (!a || !b) continue;
          const x1 = a.right - origin.left;
          const y1 = a.top + a.height / 2 - origin.top;
          const x2 = b.left - origin.left;
          const y2 = b.top + b.height / 2 - origin.top;
          const bend = Math.max(24, (x2 - x1) / 2);
          next.push({
            from: dep,
            to: o.id,
            d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`,
          });
        }
      }
      setEdges(next);
      setSize({ w: box.scrollWidth, h: box.scrollHeight });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (boxRef.current) observer?.observe(boxRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [objectives, columns, independent, shownIds]);

  useEffect(() => reveal(boxRef.current, selected), [selected]);

  // An edge on the chain of prerequisites of the lit objective, or on the
  // chain of what waits on it.
  const edgeClass = (e: { from: string; to: string }) => {
    if (!lit) return "";
    if (up?.has(e.from) && (e.to === lit || up.has(e.to))) return "up";
    if (down?.has(e.to) && (e.from === lit || down.has(e.from))) return "down";
    return "dim";
  };
  const nodeClass = (id: string) => {
    if (!lit) return "";
    if (id === lit) return " lit";
    if (up?.has(id)) return " up";
    if (down?.has(id)) return " down";
    return " dim";
  };
  const node = (o: Objective) => {
    const st = stage(o, rel.get(o.id)!);
    const hidden = o.dependsOn.filter((d) => !shownIds.has(d));
    return (
      <button
        key={o.id}
        data-objective={o.id}
        ref={(el) => {
          if (el) nodes.current.set(o.id, el);
          else nodes.current.delete(o.id);
        }}
        className={`bp-node prio-${o.priority} st-${o.status}${nodeClass(o.id)}${o.id === selected ? " selected" : ""}`}
        onClick={() => onSelect(o.id)}
        // A tap raises pointer enter but never leave: hover is for mice.
        onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(o.id)}
        onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}
      >
        <span className="bp-node-title">
          <InlineMd>{o.title}</InlineMd>
        </span>
        <span className="bp-node-meta">
          {o.id}
          {st && <span className={`bp-stage stage-${st.replace(" ", "-")}`}>{st}</span>}
          {o.status !== "active" && (
            <span className={`bp-pill st-${o.status}`}>{STATUS_LABEL[o.status]}</span>
          )}
          {hidden.length > 0 && (
            <span className="bp-hidden" title={`Not shown: ${hidden.join(", ")}`}>
              +{hidden.length} not shown
            </span>
          )}
        </span>
      </button>
    );
  };
  const lines = (layer: "under" | "over") => (
    <svg className={`bp-edges ${layer}`} width={size.w} height={size.h} aria-hidden="true">
      {edges
        .filter((e) => (layer === "over") === ["up", "down"].includes(edgeClass(e)))
        .map((e) => (
          <path key={`${e.from}>${e.to}`} className={edgeClass(e)} d={e.d} />
        ))}
    </svg>
  );

  return (
    <div className="bp-graph" ref={boxRef}>
      {lines("under")}
      {columns.map((col, i) => (
        <div key={i} className="bp-column">
          <div className="bp-column-title">Step {i + 1}</div>
          {col.map(node)}
        </div>
      ))}
      {independent.length > 0 && (
        <div className="bp-column bp-independent">
          <div className="bp-column-title">Independent</div>
          {independent.map(node)}
        </div>
      )}
      {lines("over")}
    </div>
  );
}
