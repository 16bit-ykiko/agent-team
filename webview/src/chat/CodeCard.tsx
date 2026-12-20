import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "./clipboard";

export function CodeCard({
  label,
  lang,
  source,
  getText,
  className,
  actions,
  children,
}: {
  label: string;
  lang: string;
  source?: string;
  getText?: () => string;
  className?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div
      className={className ? `code-card ${className}` : "code-card"}
      data-code-lang={lang}
      data-code-source={source}
    >
      <div className="code-card-bar">
        <span className="code-card-label">{label}</span>
        <div className="code-card-actions">
          {actions}
          <button
            type="button"
            className="code-card-btn copy-btn"
            onClick={() => {
              const value = source ?? getText?.() ?? "";
              void copyText(value).then((ok) => {
                if (!ok || !mountedRef.current) return;
                if (timerRef.current !== null) clearTimeout(timerRef.current);
                setCopied(true);
                timerRef.current = setTimeout(() => {
                  timerRef.current = null;
                  setCopied(false);
                }, 1500);
              });
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      {children}
    </div>
  );
}
