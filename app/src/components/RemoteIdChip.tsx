// Remote ID in the top bar: a small "RID" chip with a status dot, shown only
// while the vehicle has Remote ID. Its popover lists what the broadcast needs
// (transmitter, operator location, operator id, aircraft id, sending) and
// opens the Setup page.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openSetup } from "../views/SetupView";
import { checks, chipState, useRemoteId, watchRemoteId, type Check } from "../lib/remoteId";

const DOT = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad" } as const;
const TEXT = { ok: "text-ok", warn: "text-warn", bad: "text-bad" } as const;

export function RemoteIdChip() {
  const { t } = useTranslation();
  const view = useRemoteId((s) => s.view);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => watchRemoteId(), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const chip = chipState(view);
  if (!chip.show || !view) return null;
  const why = chip.first ? `${t(`remoteId.check.${chip.first.id}`)}: ${t(`remoteId.why.${chip.first.why}`, chip.first.vars ?? {})}` : t("remoteId.allGood");
  const ring = chip.tone === "bad" ? "ring-1 ring-bad/70 bg-bad/10" : chip.tone === "warn" ? "ring-1 ring-warn/50" : open ? "ring-1 ring-primary/70" : "";
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        title={`${t("remoteId.chipTitle")}\n${why}`}
        aria-label={t("remoteId.chipAria", { state: t(`remoteId.tone.${chip.tone}`) })}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap hover:bg-line focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary ${ring}`}
      >
        <span className="text-dim text-[10.5px] tracking-wide">{t("remoteId.chip")}</span>
        <i className={`w-1.5 h-1.5 rounded-full ${DOT[chip.tone]}`} />
      </button>
      {open && (
        <div className="absolute right-0 top-[28px] w-[320px] rounded-lg border border-line bg-panel shadow-xl z-50 p-2.5 text-xs" role="dialog" aria-label={t("remoteId.title")}>
          <div className="flex items-baseline justify-between mb-1.5">
            <b className="text-sm">{t("remoteId.title")}</b>
            <span className={`text-[11px] font-semibold ${TEXT[chip.tone]}`}>{t(`remoteId.tone.${chip.tone}`)}</span>
          </div>
          <ul className="flex flex-col gap-1">
            {checks(view).map((c) => (
              <CheckRow key={c.id} c={c} />
            ))}
          </ul>
          {view.vehicle_says && <p className="mt-2 px-2 py-1.5 rounded border border-line bg-raised text-[11px] text-muted font-mono break-words">{view.vehicle_says}</p>}
          {view.params?.enforce && <p className="mt-2 text-[10.5px] text-dim">{t("remoteId.enforced")}</p>}
          <button
            className="btn h-6 mt-2 w-full"
            onClick={() => {
              setOpen(false);
              openSetup("remoteid");
            }}
          >
            {t("remoteId.openSetup")}
          </button>
        </div>
      )}
    </div>
  );
}

/** One line of the checklist: a dot, what it is, and its state. */
export function CheckRow({ c }: { c: Check }) {
  const { t } = useTranslation();
  return (
    <li className="grid grid-cols-[10px_96px_1fr] items-baseline gap-1.5">
      <i className={`w-1.5 h-1.5 rounded-full self-center ${DOT[c.tone]}`} />
      <span className="text-muted">{t(`remoteId.check.${c.id}`)}</span>
      <span className={`${c.tone === "ok" ? "text-fg" : TEXT[c.tone]} truncate`} title={t(`remoteId.why.${c.why}`, c.vars ?? {})}>
        {t(`remoteId.why.${c.why}`, c.vars ?? {})}
      </span>
    </li>
  );
}
