// A collapsible settings section: a header with the section title and, while
// collapsed, a short summary of its current values. Closed by default, except
// a drawer's first section (defaultOpen); the user's choice is remembered
// (lib/folds.ts). The body stays mounted but hidden, so revealSetting() can
// find a row inside and open its section. Sections fold only inside a
// <FoldScope> (the right-side settings drawers); elsewhere, such as the Setup
// screen sharing the failsafe settings, they render as a plain section title.
// An open section links to its place in the guide (SECTION_DOCS in lib/docs.ts).
import { createContext, useContext, useEffect } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { sectionDoc } from "../lib/docs";
import { foldOpen, registerFold, toggleFold, useFolds } from "../lib/folds";
import { ReadMore } from "./ReadMore";
import { InFold, SECTION_BAR, SECTION_OPEN, SectionTitle, SetupCards } from "./ParamControls";

/** The drawer whose sections fold; ids are prefixed with it ("map.base"). */
export const FoldScope = createContext<string | null>(null);

export function Fold({
  id,
  title,
  summary,
  children,
  testId,
  defaultOpen = false,
  flat = false,
  actions,
  bare = false,
  icon: Icon,
}: {
  id: string;
  title: React.ReactNode;
  summary?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
  defaultOpen?: boolean;
  flat?: boolean;
  /** Buttons at the end of the header, shown while the section is open. */
  actions?: React.ReactNode;
  /** Outside a fold scope, show only the children (no title). */
  bare?: boolean;
  /** Before the title, where the section is a card (the Setup pages). */
  icon?: LucideIcon;
}) {
  const scope = useContext(FoldScope);
  const cards = useContext(SetupCards);
  const plain = flat || !scope;
  const key = `${scope}.${id}`;
  const open = useFolds((s) => foldOpen(s.open, key, defaultOpen));
  useEffect(() => (plain ? undefined : registerFold(key, defaultOpen)), [key, defaultOpen, plain]);
  const doc = sectionDoc(key);
  if (plain && bare) return <>{children}</>;
  if (cards)
    return (
      <section className="setup-card" data-testid={testId}>
        <header>
          {Icon && (
            <i className="fs-icon">
              <Icon size={17} />
            </i>
          )}
          <h4>{title}</h4>
          {actions}
        </header>
        {children}
      </section>
    );
  if (plain)
    return (
      <div data-testid={testId}>
        <div className="flex items-center pe-2">
          <div className="flex-1">
            <SectionTitle>{title}</SectionTitle>
          </div>
          {actions}
        </div>
        {children}
      </div>
    );
  return (
    <section data-fold={key} data-open={open} data-testid={testId} className="mt-1.5 first:mt-0">
      {/* A solid title bar that stays at the top of the drawer while its rows scroll
          under it, so it is always clear which section a row belongs to. */}
      <div className={`flex items-center ${SECTION_BAR} ${open ? SECTION_OPEN : ""}`}>
      {/* The heading wraps the button, so screen readers keep heading navigation. */}
      <h4 className="m-0 flex-1 min-w-0">
        <button
          type="button"
          data-fold-head
          aria-expanded={open}
          className="w-full flex items-center gap-2 ps-3 pe-1.5 py-2.5 text-start hover:bg-white/[.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
          onClick={() => toggleFold(key)}
        >
          <ChevronRight size={14} className={`shrink-0 text-primary transition-transform ${open ? "rotate-90" : ""}`} />
          <span data-fold-title className="min-w-min text-[13.5px] font-semibold text-fg first-letter:uppercase">
            {title}
          </span>
          {!open && summary ? <span className="ms-auto min-w-[3em] truncate ps-2 text-[11px] text-muted">{summary}</span> : null}
        </button>
      </h4>
      {open && doc ? <ReadMore path={doc} about={title} className={`shrink-0 py-2 ${actions ? "" : "pe-3"}`} /> : null}
      {open && actions ? <div className="flex items-center gap-0.5 pe-2">{actions}</div> : null}
      </div>
      <div hidden={!open} className="pt-1.5 pb-1">
        <InFold.Provider value={true}>{children}</InFold.Provider>
      </div>
    </section>
  );
}
