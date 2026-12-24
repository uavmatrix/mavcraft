// Two drones with the same MAVLink system id, one of them on a UAVcast direct
// link. MavCraft tells vehicles apart by that id, so it asks which of the two
// gets a free id (written on the drone, which then restarts its autopilot;
// never while it is armed), or opens its id parameter to change it by hand.
// "Not now" only hides the dialog: the link row keeps a "Same ID" chip that
// opens it again while the clash lasts.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Loader2, TriangleAlert } from "lucide-react";
import { core, type Firmware, type PairCandidate } from "../lib/core";
import { errorText } from "../lib/actions";
import { useApp } from "../lib/store";
import { jobCounts, moveMetaWhenDone, moveVehicleMeta, refreshPairing, registerJob, useFleet, vehicleName } from "../lib/fleet";
import { droneName, isUavlink, uavlinkId } from "../lib/uavlink";

export const clashKey = (c: { sysid: number; link: string }) => `${c.sysid}@${c.link}`;

/** Clashes the user put off, and the one they asked to see again. */
export const useClashPrompt = create<{ later: string[]; open: string | null; watch: { sysid: number; link: string } | null }>(() => ({ later: [], open: null, watch: null }));

/** Show the dialog for this clash again (from a link row's chip). */
export function openClash(c: { sysid: number; link: string }) {
  useClashPrompt.setState({ open: clashKey(c) });
}

/** The id parameter(s) to look for in Parameters, by firmware (ACFLY says PX4). */
export function sysidParamFilter(fw: Firmware): string {
  if (fw === "ardupilot") return "SYSID_THISMAV|MAV_SYSID";
  if (fw === "px4") return "MAV_SYS_ID|Lk_SysId";
  return "SYSID_THISMAV|MAV_SYSID|MAV_SYS_ID|Lk_SysId";
}

/** A drone's name by its link: a direct link's drone name, else the vehicle name. */
function nameOn(link: string, sysid: number): string {
  return isUavlink(link) ? droneName(uavlinkId(link)) : vehicleName(sysid);
}

export function LinkClashPrompt() {
  const { t } = useTranslation();
  const candidates = useFleet((f) => f.pairing.candidates);
  const vehicles = useFleet((f) => f.vehicles);
  // Picked by the core: also skips remembered vehicles that aren't heard now.
  const free = useFleet((f) => f.pairing.free_sysid);
  const taken = useFleet((f) => f.pairing.taken_sysids);
  const jobs = useFleet((f) => f.jobs);
  const { later, open, watch } = useClashPrompt();
  const [job, setJob] = useState<{ key: string; id: number; to: number; name: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which of the two gets the new id: the newcomer (false) or the fleet's vehicle (true).
  const [pickFleet, setPickFleet] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  // Asked for from a link row: any link type. Asking by itself: direct links only.
  const asked = open ? candidates.find((c) => c.clash && clashKey(c) === open) : undefined;
  const clash = asked ?? candidates.find((c: PairCandidate) => c.direct && c.clash && !later.includes(clashKey(c)));
  const shown = job ? (candidates.find((c) => clashKey(c) === job.key) ?? null) : (clash ?? null);
  const running = job ? jobs[job.id] : undefined;
  const counts = running ? jobCounts(running) : null;
  const shownKey = shown ? clashKey(shown) : null;

  // Armed state and the other drones change without a pairing event: look again while asking.
  useEffect(() => {
    if (!shown && !job) return;
    const timer = window.setInterval(() => void refreshPairing(), 2000);
    return () => window.clearInterval(timer);
  }, [shown, job]);

  // Changed by hand: once that drone speaks with a new id on its link and the
  // old id is quiet, the core moves it over, so the other drone can join.
  useEffect(() => {
    if (!watch) return;
    const timer = window.setInterval(() => void refreshPairing(), 2000);
    return () => window.clearInterval(timer);
  }, [watch]);
  useEffect(() => {
    if (!watch) return;
    const own = vehicles.find((v) => v.sysid === watch.sysid && v.link === watch.link);
    if (!own) {
      useClashPrompt.setState({ watch: null });
      return;
    }
    const moved = candidates.find((x) => x.link === watch.link && x.sysid !== watch.sysid && !x.clash);
    if (!moved || own.health === "ok") return;
    void core
      .pairMoved(watch.sysid, watch.link, moved.sysid)
      .then(() => {
        moveVehicleMeta(watch.sysid, watch.link, moved.sysid);
        useClashPrompt.setState({ watch: null });
      })
      .catch(() => undefined);
  }, [watch, vehicles, candidates]);

  // A new clash starts with the newcomer picked and the suggested id.
  useEffect(() => {
    setPickFleet(false);
    setTyped(null);
    setError(null);
  }, [shownKey]);

  // Done or failed: the job's own rows said so; close after a moment.
  useEffect(() => {
    if (!counts || counts.done + counts.failed === 0) return;
    const timer = window.setTimeout(() => setJob(null), counts.done ? 2500 : 8000);
    return () => window.clearTimeout(timer);
  }, [counts?.done, counts?.failed]);

  if (!shown && !job) return null;
  const c = shown;
  const link = c?.link ?? job!.key.slice(job!.key.indexOf("@") + 1);
  const sysid = c?.sysid ?? Number(job!.key.split("@")[0]);
  const name = nameOn(link, sysid);
  const other = vehicles.find((v) => v.sysid === sysid && v.link !== link);
  // The drone already in the fleet goes by its own link's name: a name given
  // to the system id may belong to the newcomer ("Df3 … like DF3").
  const otherName = other ? (isUavlink(other.link) ? nameOn(other.link, sysid) : vehicleName(sysid)) : t("top.sysid", { id: sysid });
  const pick = pickFleet && other ? { link: other.link, name: otherName, armed: other.armed, firmware: other.firmware } : { link, name, armed: !!c?.armed, firmware: c?.firmware ?? "generic" };
  const n = typed === null ? free : Number(typed);
  const badId = typed !== null && (!Number.isInteger(n) || n < 1 || n > 250) ? t("uavlink.clash.idRange") : typed !== null && taken.includes(n) ? t("uavlink.clash.idTaken", { id: n }) : null;
  const to = job?.to ?? n;
  const close = () => {
    const keys = [c && clashKey(c), useClashPrompt.getState().open].filter((k): k is string => !!k);
    useClashPrompt.setState((s) => ({ later: [...new Set([...s.later, ...keys])], open: null }));
    setJob(null);
    setError(null);
  };
  const fix = async () => {
    if (!c || sending || badId || !to) return;
    setSending(true);
    setError(null);
    try {
      const id = await core.pairReassign(sysid, pick.link, to);
      registerJob(id, "reassign", t("pair.reassignLabel", { from: sysid, to }), [sysid], undefined, { [sysid]: pick.name });
      void moveMetaWhenDone(id, pick.link, to);
      setJob({ key: clashKey(c), id, to, name: pick.name });
    } catch (e) {
      // Shown in the dialog, next to the button that was pressed.
      setError(errorText(e));
      void refreshPairing();
    } finally {
      setSending(false);
    }
  };
  // Change it by hand: that drone becomes the fleet's vehicle with this id
  // (the other one waits as a clash), then Parameters opens on its id setting.
  const manual = async () => {
    if (!c || sending) return;
    setSending(true);
    setError(null);
    try {
      if (!pickFleet) await core.pairSwap(sysid, link);
      await core.setActive(sysid).catch(() => undefined);
      close();
      // After a swap the other drone is the clash: don't pop up over Parameters.
      if (other) useClashPrompt.setState((s) => ({ later: [...new Set([...s.later, clashKey({ sysid, link: other.link })])] }));
      useClashPrompt.setState({ watch: { sysid, link: pick.link } });
      useApp.getState().set({ view: "params", paramFilter: sysidParamFilter(pick.firmware) });
    } catch (e) {
      setError(errorText(e));
      void refreshPairing();
    } finally {
      setSending(false);
    }
  };
  const busy = !!job || sending;
  // The job's own step text ("Restarting…", "No answer: …").
  const row = running ? Object.values(running.rows)[0] : undefined;
  const rowText = row?.text ? t(row.text.key, row.text.vars ?? {}) : null;

  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4">
      <div role="alertdialog" aria-modal="true" aria-labelledby="link-clash-title" className="panel bg-panel shadow-2xl w-full max-w-[480px] flex flex-col">
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warn" />
          <div className="flex-1 min-w-0">
            <div id="link-clash-title" className="text-[14px] font-semibold">
              {t("uavlink.clash.title")}
            </div>
            <div className="text-[11.5px] text-dim mt-0.5">{t("uavlink.clash.sub", { name, other: otherName, sysid })}</div>
          </div>
        </div>
        <div className="px-4 py-3 flex flex-col gap-2.5 text-[12.5px]">
          <p>{t("uavlink.clash.why")}</p>
          {!job && c && (
            <>
              <div className="flex flex-col gap-1" role="radiogroup" aria-label={t("uavlink.clash.which")}>
                <div className="text-[11px] text-dim">{t("uavlink.clash.which")}</div>
                {[
                  { fleet: false, label: name, note: t("uavlink.clash.newcomer"), armed: c.armed },
                  ...(other ? [{ fleet: true, label: otherName, note: t("uavlink.clash.inFleet"), armed: other.armed }] : []),
                ].map((o) => (
                  <label key={String(o.fleet)} className={`flex items-center gap-2 px-2 py-1.5 rounded border cursor-pointer ${pickFleet === o.fleet ? "border-primary/70 bg-primary/[0.06]" : "border-line/70"}`}>
                    <input type="radio" name="clash-pick" checked={pickFleet === o.fleet} onChange={() => setPickFleet(o.fleet)} />
                    <span className="font-semibold">{o.label}</span>
                    <span className="text-[11px] text-dim">{o.note}</span>
                    {o.armed && <span className="ms-auto text-[10px] text-warn">{t("uavlink.clash.armedShort")}</span>}
                  </label>
                ))}
              </div>
              <label className="flex items-center gap-2">
                <span className="text-[11px] text-dim">{t("uavlink.clash.newId")}</span>
                <input
                  className="input h-7 w-16 num"
                  inputMode="numeric"
                  value={typed ?? (free ? String(free) : "")}
                  onChange={(e) => setTyped(e.target.value.replace(/\D/g, "").slice(0, 3))}
                  aria-invalid={!!badId}
                />
                {badId ? <span className="text-[11px] text-bad">{badId}</span> : <span className="text-[11px] text-dim">{t("uavlink.clash.idFree")}</span>}
              </label>
            </>
          )}
          {to ? (
            <p className="text-muted">{t("uavlink.clash.what", { name: pick.name, to })}</p>
          ) : (
            <p className="text-warn">{t("uavlink.clash.noFree", { name: pick.name })}</p>
          )}
          {pick.armed && !job && (
            <p className="text-warn flex gap-1.5">
              <TriangleAlert size={13} className="mt-[2px] shrink-0" />
              {t("uavlink.clash.armed", { name: pick.name })}
            </p>
          )}
          {error && !job && (
            <p className="text-bad" role="alert">
              {t("uavlink.clash.notStarted", { error })}
            </p>
          )}
          {job && (
            <p className={counts?.failed ? "text-bad" : counts?.done ? "text-ok" : "text-muted"}>
              {counts?.failed ? (
                <>
                  {t("uavlink.clash.failed")}
                  {rowText && <span className="block text-[11.5px] mt-0.5">{rowText}</span>}
                </>
              ) : counts?.done ? (
                t("uavlink.clash.done", { name: job.name, to })
              ) : (
                <span className="flex items-center gap-1.5">
                  <Loader2 size={13} className="animate-spin" />
                  {rowText ?? t("uavlink.clash.working", { name: job.name, to })}
                </span>
              )}
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 px-4 py-2.5 border-t border-line/70">
          <button className="btn h-8 me-auto" onClick={close}>
            {job ? t("uavlink.clash.close") : t("uavlink.clash.notNow")}
          </button>
          {!job && c && (
            <button className="btn h-8" disabled={busy || pick.armed} title={t("uavlink.clash.manualHelp", { name: pick.name })} onClick={() => void manual()}>
              {t("uavlink.clash.manual")}
            </button>
          )}
          {!job && c && to > 0 && (
            <button className="btn btn-primary h-8 flex items-center gap-1.5" disabled={pick.armed || busy || !!badId} onClick={() => void fix()}>
              {sending && <Loader2 size={13} className="animate-spin" />}
              {t("uavlink.clash.fix", { to })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
