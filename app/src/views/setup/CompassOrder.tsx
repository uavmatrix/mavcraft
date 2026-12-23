// Compass priority order (ArduPilot 4.1+): drag the compasses into the order
// the autopilot should use them, switch each on or off for yaw, and remove
// ones that are gone. Saving writes COMPASS_PRIOn_ID / COMPASS_USEn and asks
// for a reboot, which is when ArduPilot applies the order.
import { useMemo, useState } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, GripVertical, X } from "lucide-react";
import { core } from "../../lib/core";
import { run } from "../../lib/actions";
import { useApp, useVehicle } from "../../lib/store";
import { useFleet } from "../../lib/fleet";
import { setCompassRebooting, useCompassCalReboot } from "../../lib/compassReboot";
import { rebootAndReload } from "../../lib/rebootReload";
import { busText, compassOrder, moveEntry, priorityWrites, sensorName, SLOTS, type CompassEntry } from "../../lib/compassPriority";
import { SectionTitle } from "../../components/ParamControls";
import { ConfirmButton } from "../../components/VehicleActions";
import { Lead } from "./common";

/**
 * Vehicles with a saved order that a reboot hasn't applied yet. Kept outside
 * the page, so leaving Setup doesn't lose it: a removed compass leaves the
 * others in their slots, so the parameters alone can't show it.
 */
const usePending = create<{ sysids: number[]; set: (sysid: number, on: boolean) => void }>((set) => ({
  sysids: [],
  set: (sysid, on) => set((s) => ({ sysids: on ? [...new Set([...s.sysids, sysid])] : s.sysids.filter((x) => x !== sysid) })),
}));

/** Reboots the vehicle on show and reads its settings again: a new order and
 *  a finished calibration both wait for that. */
export function useCompassReboot() {
  const { t } = useTranslation();
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const rebooting = useCompassCalReboot((s) => s.rebooting.includes(sysid));
  const reboot = async () => {
    // Both buttons on the page reboot the same vehicle.
    if (useCompassCalReboot.getState().rebooting.includes(sysid)) return;
    setCompassRebooting(sysid, true);
    const back = await rebootAndReload({
      reboot: async () => {
        if ((await run(core.reboot(), "actions.rebooting")) === undefined) throw new Error("reboot refused");
      },
      health: () => useFleet.getState().vehicles.find((v) => v.sysid === sysid)?.health,
      refresh: () => core.refreshParams(),
    }).catch(() => false);
    setCompassRebooting(sysid, false);
    if (back) usePending.getState().set(sysid, false);
    else useApp.getState().toast("warn", t("setup.compass.prio.notBack"));
  };
  return { rebooting, reboot };
}

export function CompassOrder() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const order = useMemo(() => compassOrder(params), [params]);
  const [draft, setDraft] = useState<CompassEntry[] | null>(null);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const { rebooting, reboot } = useCompassReboot();
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const saved = usePending((s) => s.sysids.includes(sysid));
  if (!order || (order.entries.length === 0 && !saved)) return null;

  const list = draft ?? order.entries;
  const writes = priorityWrites(params, list);
  const dirty = draft !== null && writes.length > 0;
  // No edits while a save is on its way: the save clears the draft it sent.
  const edit = (next: CompassEntry[]) => !busy && setDraft(next);
  const move = (from: number, to: number) => edit(moveEntry(list, from, to));

  const save = async () => {
    setBusy(true);
    const ok = await run(core.setParams(writes), "setup.compass.prio.saved");
    setBusy(false);
    if (ok !== undefined) {
      setDraft(null);
      usePending.getState().set(sysid, true);
    }
  };
  const needsReboot = order.rebootNeeded || saved;

  return (
    <>
      <SectionTitle>{t("setup.compass.prio.title")}</SectionTitle>
      <Lead>{t("setup.compass.prio.lead")}</Lead>
      <div className="mx-3 rounded-lg border border-line bg-panel overflow-hidden" onDragEnd={() => setDrag(null)}>
        {list.map((c, i) => (
          <div key={c.id}>
            {i === SLOTS && <div className="px-3 py-1 text-[10.5px] text-dim bg-raised/50 border-t border-line">{t("setup.compass.prio.notUsedBelow", { n: SLOTS })}</div>}
            <Row
              c={c}
              i={i}
              count={list.length}
              locked={busy || rebooting}
              dragOver={drag !== null && drag.over === i && drag.from !== i}
              onDragStart={() => setDrag({ from: i, over: i })}
              onDragOver={() => drag && drag.over !== i && setDrag({ ...drag, over: i })}
              onDrop={() => {
                if (drag) move(drag.from, i);
                setDrag(null);
              }}
              onMove={(to) => move(i, to)}
              onUse={(use) => edit(list.map((x) => (x.id === c.id ? { ...x, use } : x)))}
              onRemove={() => edit(list.filter((x) => x.id !== c.id))}
            />
          </div>
        ))}
        {(dirty || needsReboot) && (
          <div className="flex items-center gap-2 px-3 py-2 border-t border-line bg-raised/40">
            {dirty ? (
              <>
                <span className="text-[11.5px] text-muted me-auto">{t("setup.compass.prio.unsaved", { count: writes.length })}</span>
                <button className="btn btn-ghost h-6" disabled={busy} onClick={() => setDraft(null)}>
                  {t("setup.compass.prio.undo")}
                </button>
                <button className="btn btn-primary h-6" disabled={busy || armed} title={armed ? t("setup.disarmFirst") : undefined} onClick={() => void save()}>
                  {busy ? t("setup.working") : t("setup.compass.prio.save")}
                </button>
              </>
            ) : (
              <>
                <span className="text-[11.5px] text-warn me-auto">{t(rebooting ? "setup.compass.prio.rebooting" : "setup.compass.prio.rebootNeeded")}</span>
                <ConfirmButton className="btn h-6 shrink-0" disabled={armed || rebooting} confirmText={t("setup.compass.prio.rebootConfirm")} onConfirm={() => void reboot()}>
                  {rebooting ? t("setup.working") : t("setup.compass.prio.reboot")}
                </ConfirmButton>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

interface RowProps {
  c: CompassEntry;
  i: number;
  count: number;
  /** Saving or rebooting: no edits until it is done. */
  locked: boolean;
  dragOver: boolean;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onMove: (to: number) => void;
  onUse: (use: boolean) => void;
  onRemove: () => void;
}

function Row({ c, i, count, locked, dragOver, onDragStart, onDragOver, onDrop, onMove, onUse, onRemove }: RowProps) {
  const { t } = useTranslation();
  const used = i < SLOTS;
  const name = sensorName(c.dev) ?? (c.dev.bus === "dronecan" ? t("setup.compass.prio.dronecan") : t("setup.compass.prio.unknown"));
  const status =
    c.state === "missing"
      ? { text: t("setup.compass.prio.missing"), cls: "text-bad" }
      : !used
        ? { text: t("setup.compass.prio.notUsed"), cls: "text-dim" }
        : c.calibrated === false
          ? { text: t("setup.compass.prio.uncalibrated"), cls: "text-warn" }
          : !c.use
            ? { text: t("setup.compass.prio.off"), cls: "text-dim" }
            : { text: i === 0 ? t("setup.compass.prio.primary") : t("setup.compass.prio.ok"), cls: "text-ok" };
  return (
    <div
      draggable={!locked}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(c.id));
        onDragStart();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        onDragOver();
      }}
      onDrop={(e) => {
        e.preventDefault();
        onDrop();
      }}
      className={`grid grid-cols-[14px_18px_1fr_auto] items-center gap-x-2 px-2 py-1.5 border-t border-line/60 first:border-t-0 ${dragOver ? "bg-primary/10 shadow-[inset_0_2px_0_var(--primary)]" : ""} ${used ? "" : "opacity-70"}`}
      title={`${t("setup.compass.prio.devId")} ${c.id}`}
    >
      <GripVertical size={13} className="text-dim cursor-grab" aria-hidden />
      <span className={`num text-[12px] text-center ${used ? "text-fg font-semibold" : "text-dim"}`}>{used ? i + 1 : "–"}</span>
      <div className="min-w-0">
        <div className="flex items-baseline gap-1.5 min-w-0">
          <b className="text-[12px] truncate">{name}</b>
          {c.external !== null && <span className="text-[10.5px] text-dim">{t(c.external ? "setup.compass.prio.external" : "setup.compass.prio.internal")}</span>}
          <span className={`text-[10.5px] ms-auto shrink-0 ${status.cls}`}>{status.text}</span>
        </div>
        <div className="text-[10.5px] text-dim num truncate">{busText(c.dev, t)}</div>
      </div>
      <div className="flex items-center gap-1">
        {used && c.state !== "missing" && (
          <div className="seg" role="group" aria-label={t("setup.compass.prio.use")}>
            <button data-on={c.use} disabled={locked} onClick={() => !c.use && onUse(true)}>
              {t("setup.on")}
            </button>
            <button data-on={!c.use} disabled={locked} onClick={() => c.use && onUse(false)}>
              {t("setup.off")}
            </button>
          </div>
        )}
        {c.state === "missing" && (
          <button className="btn btn-danger h-6 px-1.5 text-[11px]" disabled={locked} onClick={onRemove} title={t("setup.compass.prio.removeHelp")}>
            <X size={12} />
            {t("setup.compass.prio.remove")}
          </button>
        )}
        <button className="btn btn-ghost h-6 w-6 px-0" disabled={locked || i === 0} onClick={() => onMove(i - 1)} aria-label={t("setup.compass.prio.up")} title={t("setup.compass.prio.up")}>
          <ChevronUp size={13} />
        </button>
        <button className="btn btn-ghost h-6 w-6 px-0" disabled={locked || i === count - 1} onClick={() => onMove(i + 1)} aria-label={t("setup.compass.prio.down")} title={t("setup.compass.prio.down")}>
          <ChevronDown size={13} />
        </button>
      </div>
    </div>
  );
}
