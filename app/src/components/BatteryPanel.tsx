// Battery panel: one block per battery of the active vehicle with its cells
// (bars, lowest, highest, spread), pack voltage, current, use, time left,
// temperature, charge state and faults, plus what a smart battery says about
// itself (cycles, health, serial). Shown in the Status drawer's Batteries tab
// and as a Fly view gadget; the logbook of packs flown sits under the list.
// Data comes from lib/battery.ts, which the core feeds.
import { useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { EXAMPLE_BATTERIES, ExampleValues } from "../lib/gadgetExample";
import type { TFunction } from "i18next";
import { BatteryFull, BatteryCharging, Layers, Lock, LockOpen, Palette, Trash2 } from "lucide-react";
import type { BatteryView } from "../lib/core";
import { batteryTone, cellFill, cellRange, cellTone, chargeTone, fmtTimeLeft, logRows, packName, remainingTone, spreadTone, tempTone, useBatteries, useBatteryLog, watchBatteries, type Tone } from "../lib/battery";
import { fmtUnit, useUnits } from "../lib/units";
import type { GadgetCfg } from "../lib/store";
import { Item, MenuBox, Sep, MoveItems, type MoveTo } from "./GadgetMenu";
import { isolate } from "../lib/bidi";
import { locale } from "../lib/locale";

const TEXT: Record<Tone, string> = { ok: "text-fg", warn: "text-warn", bad: "text-bad", dim: "text-dim" };
const DOT: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", dim: "bg-line" };
const BAR: Record<Tone, string> = { ok: "var(--ok)", warn: "var(--warn)", bad: "var(--bad)", dim: "var(--line)" };
const CHIP: Record<Tone, string> = { bad: "bg-bad/90 text-white", warn: "bg-warn/20 text-warn", ok: "bg-ok/15 text-ok", dim: "bg-raised text-dim" };

const num = (v: number | null, d: number) => (v === null || !Number.isFinite(v) ? "—" : v.toFixed(d));

/** "Battery 1", or the pack's own name. */
function title(t: TFunction, b: BatteryView): string {
  return packName(b) ?? t("battery.name", { n: b.id + 1 });
}

/** The batteries of the active vehicle, kept fresh while shown. */
function useBatteryList(): BatteryView[] | null {
  useEffect(() => watchBatteries(), []);
  const v = useBatteries((s) => s.view);
  if (useContext(ExampleValues)) return EXAMPLE_BATTERIES;
  return v?.sysid ? v.batteries : null;
}

// ---------------------------------------------------------------- one battery

function Cells({ b, h = 54 }: { b: BatteryView; h?: number }) {
  const { t } = useTranslation();
  const range = cellRange(b);
  return (
    <div className="flex items-stretch gap-[3px]" style={{ height: h }} role="list" aria-label={t("battery.cells")}>
      {b.cells.map((v, i) => {
        const tone = cellTone(v, b);
        return (
          <div key={i} role="listitem" className="flex-1 min-w-0 flex flex-col items-center gap-0.5" title={t("battery.cell", { n: i + 1, v: v.toFixed(3) })} data-cell={v.toFixed(3)} data-tone={tone}>
            <div className="relative w-full flex-1 rounded-[3px] bg-raised overflow-hidden">
              <div className="absolute inset-x-0 bottom-0" style={{ height: `${Math.max(4, cellFill(v, range) * 100)}%`, background: BAR[tone], opacity: tone === "ok" ? 0.7 : 0.95 }} />
            </div>
            <span className={`num text-[9.5px] leading-none ${TEXT[tone]}`} data-gl="detail">{v.toFixed(2)}</span>
          </div>
        );
      })}
    </div>
  );
}

function Stat({ label, value, tone = "ok", title: tip }: { label: string; value: string; tone?: Tone; title?: string }) {
  return (
    <div className="min-w-0" title={tip}>
      <div className="text-[9.5px] uppercase tracking-wider text-dim truncate" data-gl="label">
        {label}
      </div>
      <div className={`num text-[13px] font-semibold leading-tight truncate ${TEXT[tone]}`} data-gl="value" data-gl-tone={tone === "ok" ? undefined : tone}>
        {value}
      </div>
    </div>
  );
}

/** Everything about one battery. `compact` (the gadget) leaves out the smart-battery details. */
export function BatteryBlock({ b, compact = false }: { b: BatteryView; compact?: boolean }) {
  const { t } = useTranslation();
  useUnits((u) => u.temp);
  const tone = batteryTone(b);
  const charge = chargeTone(b.charge_state);
  const spread = spreadTone(b.cell_spread);
  const pct = b.remaining;
  const info = b.info;
  return (
    <section className="px-3 py-2.5 grid gap-2" data-battery={b.id} data-tone={tone} aria-label={title(t, b)}>
      <header className="flex items-center gap-1.5 min-w-0">
        <span className={`w-2 h-2 rounded-full shrink-0 ${DOT[tone]}`} />
        <span className="font-semibold text-[12.5px] truncate" data-gl="label">
          {title(t, b)}
        </span>
        {b.function !== "unknown" && b.function !== "all" && (
          <span className="text-[10.5px] text-dim shrink-0" data-gl="detail">
            {t(`battery.fn.${b.function}`)}
          </span>
        )}
        {b.charge_state !== "unknown" && (
          <span className={`ms-auto rounded px-1.5 leading-[16px] text-[10px] font-semibold uppercase tracking-wider whitespace-nowrap ${CHIP[charge]}`} data-charge={b.charge_state} data-gl="detail">
            {b.charge_state === "charging" && <BatteryCharging size={10} className="inline -mt-px me-0.5" />}
            {t(`battery.state.${b.charge_state}`)}
          </span>
        )}
      </header>

      {/* pack line: voltage, current, charge left, time left */}
      <div className="grid grid-cols-4 gap-2">
        <Stat label={t("battery.voltage")} value={isolate(`${num(b.voltage, b.voltage !== null && b.voltage >= 100 ? 0 : 2)} V`)} />
        <Stat label={t("battery.current")} value={isolate(`${num(b.current, 1)} A`)} />
        <Stat label={t("battery.remaining")} value={pct === null ? "—" : isolate(`${pct} %`)} tone={remainingTone(pct)} />
        <Stat
          label={t("battery.timeLeft")}
          value={fmtTimeLeft(b.time_left)}
          tone={b.time_left === null ? "dim" : "ok"}
          title={b.time_left_source ? t(`battery.timeFrom.${b.time_left_source}`) : t("battery.timeNone")}
        />
      </div>

      {b.cells.length > 0 ? (
        <div className="grid gap-1">
          <Cells b={b} h={compact ? 40 : 54} />
          <div className="flex items-center gap-3 text-[10.5px] text-dim num whitespace-nowrap" data-gl="detail">
            <span className="min-w-0 truncate">
              {!compact && <>{t("battery.cellsN", { n: b.cells.length })} · </>}
              {t("battery.low")} <span className={TEXT[cellTone(b.cell_min!, b)]}>{num(b.cell_min, 3)}</span> · {t("battery.high")} <span className="text-fg">{num(b.cell_max, 3)}</span>
            </span>
            <span className={`ms-auto shrink-0 ${TEXT[spread]}`} data-spread={b.cell_spread?.toFixed(3)} title={t("battery.spreadHelp")}>
              Δ {b.cell_spread === null ? "—" : `${Math.round(b.cell_spread * 1000)} mV`}
            </span>
          </div>
        </div>
      ) : (
        !compact && (
          <div className="text-[10.5px] text-dim" data-gl="detail">
            {t("battery.noCells")}
          </div>
        )
      )}

      <div className={`grid gap-2 ${compact ? "grid-cols-3" : "grid-cols-4"}`}>
        <Stat label={t("battery.used")} value={b.used_mah === null ? "—" : isolate(`${Math.round(b.used_mah)} mAh`)} />
        {!compact && <Stat label={t("battery.energy")} value={b.used_wh === null ? "—" : isolate(`${b.used_wh.toFixed(1)} Wh`)} />}
        <Stat label={t("battery.temp")} value={b.temperature === null ? "—" : fmtUnit("temp", b.temperature)} tone={tempTone(b.temperature)} />
        <Stat label={t("battery.capacity")} value={b.capacity_mah === null ? "—" : isolate(`${Math.round(b.capacity_mah)} mAh`)} />
      </div>

      {!compact && info && (
        <div className="grid grid-cols-4 gap-2" data-info={info.source}>
          <Stat label={t("battery.cycles")} value={info.cycles === null ? "—" : String(info.cycles)} />
          <Stat label={t("battery.health")} value={info.health === null ? "—" : isolate(`${info.health} %`)} tone={info.health === null ? "dim" : info.health < 70 ? "bad" : info.health < 80 ? "warn" : "ok"} />
          <Stat label={t("battery.serial")} value={info.serial ?? "—"} title={info.serial ?? undefined} />
          <Stat label={t("battery.made")} value={fmtDate(info.manufacture_date)} />
        </div>
      )}
      {compact && info && (info.cycles !== null || info.health !== null) && (
        <div className="text-[10.5px] text-dim num" data-gl="detail">
          {info.cycles !== null && t("battery.cyclesN", { n: info.cycles })}
          {info.cycles !== null && info.health !== null && " · "}
          {info.health !== null && t("battery.healthN", { n: info.health })}
        </div>
      )}

      {(b.faults.length > 0 || b.mode) && (
        <div className="flex flex-wrap gap-1">
          {b.faults.map((f) => (
            <span key={f} className={`rounded px-1.5 leading-[16px] text-[10px] font-semibold ${CHIP.bad}`} data-fault={f} data-gl="detail">
              {t(`battery.fault.${f}`)}
            </span>
          ))}
          {b.mode && <span className={`rounded px-1.5 leading-[16px] text-[10px] font-semibold ${CHIP.warn}`} data-gl="detail">{t(`battery.mode.${b.mode}`)}</span>}
        </div>
      )}
    </section>
  );
}

/** "14032025" or "14/03/2025" to "03/2025": the month is what tells a pack's age. */
function fmtDate(d: string | null): string {
  if (!d) return "—";
  const m = /^(\d{2})\/?(\d{2})\/?(\d{4})$/.exec(d);
  return m ? `${m[2]}/${m[3]}` : d;
}

// ---------------------------------------------------------------- drawer tab

/** The Batteries tab of the Status drawer: every battery, then the logbook. */
export function BatteryList() {
  const { t } = useTranslation();
  const list = useBatteryList();
  return (
    <div className="h-full overflow-y-auto">
      {list === null ? (
        <div className="px-6 py-10 text-center text-[12px] text-dim">{t("battery.noVehicle")}</div>
      ) : list.length === 0 ? (
        <div className="px-6 py-10 text-center text-[12px] text-dim">{t("battery.none")}</div>
      ) : (
        <div className="divide-y divide-line/60">
          {list.map((b) => (
            <BatteryBlock key={`${b.compid}:${b.id}`} b={b} />
          ))}
        </div>
      )}
      <Logbook />
    </div>
  );
}

function Logbook() {
  const { t } = useTranslation();
  const packs = useBatteryLog((s) => s.packs);
  const set = useBatteryLog((s) => s.set);
  const rows = logRows(packs);
  const date = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleDateString(locale(), { day: "numeric", month: "short" }));
  return (
    <div className="border-t border-line/60 mt-1">
      <div className="px-3 pt-2.5 pb-1 flex items-center gap-1.5">
        <Layers size={12} className="text-primary" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim">{t("battery.log.title")}</span>
        <span className="ms-auto num text-[10px] text-dim">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-3 pb-3 text-[11px] text-dim">{t("battery.log.empty")}</p>
      ) : (
        <table className="w-full text-[11px] num" aria-label={t("battery.log.title")}>
          <thead>
            <tr className="text-[9.5px] uppercase tracking-wider text-dim text-start">
              <th className="ps-3 py-1 font-normal text-start">{t("battery.log.pack")}</th>
              <th className="ps-2 font-normal text-end whitespace-nowrap">{t("battery.cycles")}</th>
              <th className="ps-2 font-normal text-end whitespace-nowrap">{t("battery.log.flights")}</th>
              <th className="ps-2 font-normal text-end whitespace-nowrap" title={t("battery.log.worstSpreadHelp")}>
                {t("battery.log.worstSpread")}
              </th>
              <th className="ps-2 font-normal text-end whitespace-nowrap">{t("battery.log.lastFlown")}</th>
              <th className="pe-2" aria-hidden />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.serial} className="border-t border-line/40 group" data-pack={r.serial}>
                <td className="ps-3 py-1 max-w-0 w-[40%]">
                  <div className="truncate text-fg" title={r.name ?? r.serial}>
                    {r.serial}
                  </div>
                  {r.name && <div className="truncate text-[10px] text-dim">{r.name}</div>}
                </td>
                <td className="ps-2 text-end">{r.cycles ?? "—"}</td>
                <td className="ps-2 text-end">{r.flights}</td>
                <td className={`ps-2 text-end whitespace-nowrap ${TEXT[spreadTone(r.worstSpread)]}`}>{r.worstSpread === null ? "—" : `${Math.round(r.worstSpread * 1000)} mV`}</td>
                <td className="ps-2 text-end text-dim whitespace-nowrap">{date(r.lastFlown)}</td>
                <td className="pe-2 ps-1 text-end">
                  <button
                    className="text-dim opacity-40 group-hover:opacity-100 focus-visible:opacity-100 hover:text-bad"
                    title={t("battery.log.forget")}
                    aria-label={t("battery.log.forget")}
                    onClick={() => {
                      const next = { ...packs };
                      delete next[r.serial];
                      set({ packs: next });
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="px-3 py-2 text-[10px] text-dim">{t("battery.log.hint")}</p>
    </div>
  );
}

// ---------------------------------------------------------------- gadget

export type BatteryMenuAt = { x: number; y: number };

export interface BatteryFrame {
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  update: (p: Partial<GadgetCfg>) => void;
}

/**
 * The Battery gadget: the batteries of the active vehicle, compact. `g.field`
 * picks one battery by id ("" shows them all).
 */
export function BatteryGadget({ g, frame, menu, setMenu, returnFocus }: { g: GadgetCfg; frame: BatteryFrame; menu: BatteryMenuAt | null; setMenu: (m: BatteryMenuAt | null) => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const list = useBatteryList();
  const shown = list?.filter((b) => g.field === "" || String(b.id) === g.field) ?? null;
  return (
    <div className="absolute inset-0 flex flex-col text-[11.5px]" onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setMenu({ x: e.clientX, y: e.clientY }))}>
      <div className="flex items-center gap-1.5 min-h-7 px-2.5 shrink-0">
        <BatteryFull size={12} className="text-primary shrink-0" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim truncate" data-gl="title">
          {t("battery.title")}
        </span>
        {shown && shown.length > 1 && (
          <span className="ms-auto num text-[10px] text-dim" data-gl="detail">
            {shown.length}
          </span>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto -mt-1.5 divide-y divide-line/50">
        {shown === null ? (
          <div className="h-full grid place-items-center text-dim px-3 text-center" data-gl="detail">
            {t("battery.noVehicle")}
          </div>
        ) : shown.length === 0 ? (
          <div className="h-full grid place-items-center text-dim px-3 text-center" data-gl="detail">
            {t("battery.none")}
          </div>
        ) : (
          shown.map((b) => <BatteryBlock key={`${b.compid}:${b.id}`} b={b} compact />)
        )}
      </div>
      {menu && <BatteryMenu g={g} at={menu} frame={frame} ids={list?.map((b) => b.id) ?? []} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

function BatteryMenu({ g, at, frame, ids, onClose, returnFocus }: { g: GadgetCfg; at: BatteryMenuAt; frame: BatteryFrame; ids: number[]; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  const choices = ["", ...[...new Set(ids)].map(String)];
  if (g.field !== "" && !choices.includes(g.field)) choices.push(g.field);
  return (
    <MenuBox at={at} label={t("battery.title")} onClose={onClose} returnFocus={returnFocus}>
      {choices.map((c) => (
        <Item key={c || "all"} icon={BatteryFull} onClick={run(() => frame.update({ field: c }))}>
          {c === "" ? t("battery.showAll") : t("battery.name", { n: +c + 1 })}
          {g.field === c && <span className="ms-auto text-primary">✓</span>}
        </Item>
      ))}
      <Sep />
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("battery.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
