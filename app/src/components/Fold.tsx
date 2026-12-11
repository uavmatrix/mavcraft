// A collapsible settings section: a header with the section title and, while
// collapsed, a short summary of its current values. Closed by default; the
// open/closed state is remembered (lib/folds.ts). The body stays mounted but
// hidden, so revealSetting() can find a row inside and open its section.
import { useEffect } from "react";
import { ChevronRight } from "lucide-react";
import { registerFold, toggleFold, useFolds } from "../lib/folds";

export function Fold({
  id,
  title,
  summary,
  children,
  testId,
}: {
  id: string;
  title: React.ReactNode;
  summary?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const open = useFolds((s) => !!s.open[id]);
  useEffect(() => registerFold(id), [id]);
  return (
    <section
      data-fold={id}
      data-open={open}
      data-testid={testId}
      className="border-b border-line/60"
    >
      {/* The heading wraps the button, so screen readers keep heading navigation. */}
      <h4 className="m-0">
        <button
          type="button"
          data-fold-head
          aria-expanded={open}
          className="w-full flex items-center gap-1.5 px-3 py-2 text-start hover:bg-white/[.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
          onClick={() => toggleFold(id)}
        >
          <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} />
          <span data-fold-title className={`shrink-0 text-[10.5px] font-semibold uppercase tracking-wider ${open ? "text-primary" : "text-dim"}`}>
            {title}
          </span>
          {!open && summary ? <span className="ms-auto min-w-0 truncate ps-2 text-[11px] text-muted">{summary}</span> : null}
        </button>
      </h4>
      <div hidden={!open} className="pb-1">
        {children}
      </div>
    </section>
  );
}
