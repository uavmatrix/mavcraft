// Two drones with the same MAVLink system id, one of them on a UAVcast direct
// link. MavCraft tells vehicles apart by that id, so it asks once whether to
// give the direct link drone a free id: written on the drone, which then
// restarts its autopilot. Never while that drone is armed.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, TriangleAlert } from "lucide-react";
import { core, type PairCandidate } from "../lib/core";
import { errorText } from "../lib/actions";
import { jobCounts, refreshPairing, registerJob, useFleet, vehicleName } from "../lib/fleet";
import { droneName, isUavlink, uavlinkId } from "../lib/uavlink";

const key = (c: { sysid: number; link: string }) => `${c.sysid}@${c.link}`;

export function LinkClashPrompt() {
  const { t } = useTranslation();
  const candidates = useFleet((f) => f.pairing.candidates);
  const vehicles = useFleet((f) => f.vehicles);
  // Picked by the core: also skips remembered vehicles that aren't heard now.
  const free = useFleet((f) => f.pairing.free_sysid);
  const jobs = useFleet((f) => f.jobs);
  const [later, setLater] = useState<string[]>([]);
  const [job, setJob] = useState<{ key: string; id: number; to: number } | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clash = candidates.find((c: PairCandidate) => c.direct && c.clash && !later.includes(key(c)));
  const shown = job ? candidates.find((c) => key(c) === job.key) ?? null : clash ?? null;
  const running = job ? jobs[job.id] : undefined;
  const counts = running ? jobCounts(running) : null;

  // Armed state and the other drones change without a pairing event: look again while asking.
  useEffect(() => {
    if (!shown && !job) return;
    const timer = window.setInterval(() => void refreshPairing(), 2000);
    return () => window.clearInterval(timer);
  }, [shown, job]);

  // Done or failed: the job's own rows said so; close after a moment.
  useEffect(() => {
    if (!counts || counts.done + counts.failed === 0) return;
    const timer = window.setTimeout(() => setJob(null), counts.done ? 2500 : 6000);
    return () => window.clearTimeout(timer);
  }, [counts?.done, counts?.failed]);

  if (!shown && !job) return null;
  const c = shown;
  const link = c?.link ?? job!.key.slice(job!.key.indexOf("@") + 1);
  const sysid = c?.sysid ?? Number(job!.key.split("@")[0]);
  const name = droneName(uavlinkId(link));
  const to = job?.to ?? free;
  const other = vehicles.find((v) => v.sysid === sysid);
  // The drone already in the fleet goes by its own direct link's name: a name
  // given to the system id may belong to the other drone (the one asking now),
  // which read "Df3 has system ID 1, like DF3".
  const otherName = !other
    ? t("top.sysid", { id: sysid })
    : isUavlink(other.link) && other.link !== link
      ? droneName(uavlinkId(other.link))
      : vehicleName(other.sysid);
  const notNow = () => {
    if (c) setLater([...later, key(c)]);
    setJob(null);
    setError(null);
  };
  const fix = async () => {
    if (!c || sending) return;
    setSending(true);
    setError(null);
    try {
      const id = await core.linkReassign(c.sysid, c.link, to);
      registerJob(id, "reassign", t("pair.reassignLabel", { from: c.sysid, to }), [c.sysid]);
      setJob({ key: key(c), id, to });
    } catch (e) {
      // Shown in the dialog, next to the button that was pressed.
      setError(errorText(e));
      void refreshPairing();
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4">
      <div role="alertdialog" aria-labelledby="link-clash-title" className="panel bg-panel shadow-2xl w-full max-w-[460px] flex flex-col">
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
          {to ? (
            <p className="text-muted">{t("uavlink.clash.what", { name, to })}</p>
          ) : (
            <p className="text-warn">{t("uavlink.clash.noFree", { name })}</p>
          )}
          {c?.armed && !job && (
            <p className="text-warn flex gap-1.5">
              <TriangleAlert size={13} className="mt-[2px] shrink-0" />
              {t("uavlink.clash.armed", { name })}
            </p>
          )}
          {error && !job && (
            <p className="text-bad" role="alert">
              {t("uavlink.clash.notStarted", { error })}
            </p>
          )}
          {job && (
            <p className={counts?.failed ? "text-bad" : counts?.done ? "text-ok" : "text-muted"}>
              {counts?.failed
                ? t("uavlink.clash.failed")
                : counts?.done
                  ? t("uavlink.clash.done", { name, to })
                  : (
                    <span className="flex items-center gap-1.5">
                      <Loader2 size={13} className="animate-spin" />
                      {t("uavlink.clash.working", { name, to })}
                    </span>
                  )}
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 px-4 py-2.5 border-t border-line/70">
          <button className="btn h-8" onClick={notNow}>
            {job ? t("uavlink.clash.close") : t("uavlink.clash.notNow")}
          </button>
          {!job && c && to > 0 && (
            <button className="btn btn-primary h-8 flex items-center gap-1.5" disabled={c.armed || sending} onClick={() => void fix()}>
              {sending && <Loader2 size={13} className="animate-spin" />}
              {t("uavlink.clash.fix", { to })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
