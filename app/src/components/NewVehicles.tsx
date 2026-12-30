// New vehicles waiting to be added to the fleet.
import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Radio, RotateCcw, X } from "lucide-react";
import { run } from "../lib/actions";
import { core, type PairCandidate } from "../lib/core";
import { candidateKey, hideCandidate, jobCounts, moveMetaWhenDone, newVehicles, pairAdd, registerJob, useFleet, vehicleName } from "../lib/fleet";
import { isMspLink, linkTransport } from "../lib/linkLabel";
import { droneName, isUavlink, uavlinkId } from "../lib/uavlink";
import { HelpTip } from "./HelpTip";
import { ConfirmButton } from "./VehicleActions";

/** How a link reads in a new vehicle row: the drone's name, a UDP port, a TCP address or a serial port. */
function linkShort(url: string): string {
  if (isUavlink(url)) return droneName(uavlinkId(url));
  if (isMspLink(url)) return `${linkShort(linkTransport(url))} · MSP`;
  const m: RegExpMatchArray | null = (url as string).match(/^(udpin|udpout|udpbcast|tcpout|tcpin|serial):(.*)$/);
  if (!m) return url;
  if (m[1].startsWith("udp")) return `UDP ${m[2].split(":").pop()}`;
  if (m[1].startsWith("tcp")) return `TCP ${m[2]}`;
  return m[2].split(":")[0];
}

/**
 * Vehicles heard on a link that are not in the fleet. A vehicle on a link the
 * user added for it joins by itself; any other new system id waits here for
 * the user to add it, so commands never go to a vehicle nobody picked. Shown
 * in the Fleet list and in Connections: a phone has no Fleet list.
 */
export const NewVehicles = memo(function NewVehicles() {
  const { t } = useTranslation();
  // Select the parts, not a new array each time (zustand would loop).
  const pairing = useFleet((f) => f.pairing);
  const hidden = useFleet((f) => f.hidden);
  const list = newVehicles({ pairing, hidden });
  if (list.length === 0) return null;
  return (
    <div className="border-t border-line/70 bg-primary-soft/40" data-new-vehicles>
      <div className="flex items-center gap-1.5 px-2.5 pt-1.5 pb-0.5 text-[11px] font-semibold">
        <Radio size={11} className="text-primary animate-pulse" />
        {t("pair.newTitle", { count: list.length })}
        <HelpTip text={t("pair.newHelp")} />
      </div>
      {list.map((c) => (
        <NewVehicleRow key={candidateKey(c)} c={c} />
      ))}
    </div>
  );
});

/** Adds a vehicle that waits. While one in the fleet is armed it takes a second tap, so nothing joins a flight by a slip. */
export function AddVehicleButton({ c, className, children }: { c: PairCandidate; className: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const flying = useFleet((f) => f.vehicles.some((v) => v.armed));
  const add = () => void pairAdd(c.sysid, c.link);
  const cls = `btn btn-primary ${className}`;
  if (!flying)
    return (
      <button className={cls} onClick={add}>
        {children}
        {t("pair.add")}
      </button>
    );
  return (
    <ConfirmButton className={cls} confirmText={t("pair.confirmAdd")} onConfirm={add}>
      {children}
      <span title={t("pair.armedAdd")}>{t("pair.add")}</span>
    </ConfirmButton>
  );
}

function NewVehicleRow({ c }: { c: PairCandidate }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const jobs = useFleet((f) => f.jobs);
  const [job, setJob] = useState<{ id: number; to: number } | null>(null);
  const other = c.clash ? vehicles.find((v) => v.sysid === c.sysid) : undefined;
  const free = useFleet((f) => f.pairing.free_sysid);
  const to = job?.to ?? free;
  const counts = job && jobs[job.id] ? jobCounts(jobs[job.id]) : null;
  return (
    <div className="flex items-center gap-2 ps-2.5 pe-2 py-1 min-h-[34px]" data-new-vehicle={c.sysid}>
      <i className={`w-[7px] h-[7px] rounded-full shrink-0 ${c.age_ms < 2000 ? "bg-ok" : "bg-warn"}`} title={t("pair.heard", { s: Math.round(c.age_ms / 1000) })} />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[12px] font-semibold truncate">
          {t(`vehicleClass.${c.class}`)} {c.sysid}
        </div>
        <div className="text-[10.5px] text-dim truncate">
          {t(`firmware.${c.firmware}`)} · {linkShort(c.link)}
          {other && <span className="text-warn"> · {t("pair.clashWith", { name: vehicleName(other.sysid) })}</span>}
          {counts && (
            <span className={counts.failed ? "text-bad" : counts.done ? "text-ok" : ""}>
              {" · "}
              {counts.failed ? t("pair.reassignFailed") : counts.done ? t("pair.reassigned", { sysid: to }) : t("pair.reassigning", { sysid: to })}
            </span>
          )}
        </div>
      </div>
      {c.clash ? (
        job && !counts?.done && !counts?.failed ? (
          <Loader2 size={13} className="animate-spin text-dim" />
        ) : (
          <button
            className="btn h-6 px-2 text-[11px] gap-1"
            disabled={c.armed || !to}
            title={c.armed ? t("pair.armedNoId") : t("pair.giveIdHelp", { to })}
            onClick={async () => {
              const id = await run(core.pairReassign(c.sysid, c.link, to));
              if (id === undefined) return;
              registerJob(id, "reassign", t("pair.reassignLabel", { from: c.sysid, to }), [c.sysid]);
              void moveMetaWhenDone(id, c.link, to);
              setJob({ id, to });
            }}
          >
            <RotateCcw size={11} /> {t("pair.giveId", { to })}
          </button>
        )
      ) : (
        <AddVehicleButton c={c} className="h-6 px-2 text-[11px]" />
      )}
      <button className="btn btn-ghost h-6 w-6 p-0" title={t("pair.hide")} onClick={() => hideCandidate(c)}>
        <X size={11} />
      </button>
    </div>
  );
}
