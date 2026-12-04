import { useTranslation } from "react-i18next";
import { Download, FolderOpen, Save, Trash2, Upload, X } from "lucide-react";
import { FlyMap } from "../components/FlyMap";
import { core, type MissionItem } from "../lib/core";
import { run } from "../lib/actions";
import { distanceM, fmtDistance } from "../lib/geo";
import { CMD, EDITOR_COMMANDS, isNavWithPosition, pathLength, renumber, withCommand } from "../lib/mission";
import { live, useApp } from "../lib/store";

export function PlanView() {
  const { t } = useTranslation();
  const s = useApp();
  const items = s.mission;
  const update = (next: MissionItem[]) => s.set({ mission: renumber(next), missionDirty: true });
  const patch = (i: number, p: Partial<MissionItem>) => update(items.map((it, j) => (j === i ? { ...it, ...p } : it)));
  const remove = (i: number) => {
    update(items.filter((_, j) => j !== i));
    s.set({ selectedWp: null });
  };

  const download = async () => {
    const m = await run(core.missionDownload(), "plan.downloaded");
    if (m) s.set({ mission: m, missionDirty: false, selectedWp: null });
  };
  const upload = async () => {
    if (items.length < 2) return s.toast("warn", t("plan.empty"));
    const ok = await run(core.missionUpload(ensureHome(items)), "plan.uploaded", { count: items.length - 1 });
    if (ok !== undefined) s.set({ missionDirty: false });
  };
  const load = async () => {
    const m = await run(core.missionLoad());
    if (m) s.set({ mission: m, missionDirty: true, selectedWp: null });
  };
  const addTakeoff = () => {
    const base = items.length ? items : ensureHome([]);
    const tk: MissionItem = { seq: 1, frame: 3, command: CMD.NAV_TAKEOFF, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: s.settings.takeoffAlt };
    update([base[0], tk, ...base.slice(1)]);
  };
  const addRtl = () => {
    const base = items.length ? items : ensureHome([]);
    update([...base, withCommand({ ...base[base.length - 1], seq: base.length }, CMD.NAV_RETURN_TO_LAUNCH)]);
  };
  const total = pathLength(items, distanceM);

  return (
    <div className="absolute inset-0">
      <FlyMap editable />
      <div className="panel absolute left-2.5 top-2.5 bottom-2.5 w-[400px] z-[600] flex flex-col">
        <div className="flex items-center gap-1 px-2 py-2 border-b border-line">
          <b className="text-sm flex-1">
            {t("plan.title")} {s.missionDirty && <span className="text-warn text-xs font-normal">· {t("plan.unsaved")}</span>}
          </b>
          <button className="btn h-6 px-2" onClick={download} disabled={!s.vehicleSeen} title={t("plan.download")}>
            <Download size={13} /> {t("plan.read")}
          </button>
          <button className="btn btn-primary h-6 px-2" onClick={upload} disabled={!s.vehicleSeen} title={t("plan.upload")}>
            <Upload size={13} /> {t("plan.write")}
          </button>
        </div>
        <div className="flex items-center gap-1 px-2 py-1.5 border-b border-line">
          <button className="btn btn-ghost h-6 px-1.5" onClick={load} title={t("plan.load")}>
            <FolderOpen size={13} />
          </button>
          <button className="btn btn-ghost h-6 px-1.5" onClick={() => run(core.missionSave(items), "plan.saved")} disabled={!items.length} title={t("plan.save")}>
            <Save size={13} />
          </button>
          <button className="btn btn-ghost h-6 px-1.5" onClick={addTakeoff} title={t("plan.addTakeoff")}>
            +{t("plan.cmd.takeoff")}
          </button>
          <button className="btn btn-ghost h-6 px-1.5" onClick={addRtl} title={t("plan.addRtl")}>
            +{t("plan.cmd.rtl")}
          </button>
          <span className="flex-1" />
          <button
            className="btn btn-ghost h-6 px-1.5 text-bad"
            title={t("plan.clearLocal")}
            onClick={() => s.set({ mission: [], missionDirty: true, selectedWp: null })}
          >
            <Trash2 size={13} />
          </button>
        </div>
        <div className="grid grid-cols-[22px_1fr_64px_56px_20px] gap-1.5 px-2 py-1 text-[10.5px] text-dim border-b border-line">
          <span>#</span>
          <span>{t("plan.command")}</span>
          <span className="text-right">{t("plan.alt")}</span>
          <span className="text-right">{t("plan.param")}</span>
          <span />
        </div>
        <div className="flex-1 overflow-y-auto">
          {items.length === 0 && <p className="p-3 text-sm text-dim">{t("plan.hint")}</p>}
          {items.map((it, i) =>
            i === 0 ? (
              <div key={i} className="grid grid-cols-[22px_1fr_64px_56px_20px] gap-1.5 px-2 py-1 text-xs items-center text-muted border-b border-line/50">
                <span className="num">H</span>
                <span>{t("plan.home")}</span>
                <span />
                <span />
                <span />
              </div>
            ) : (
              <div
                key={i}
                onClick={() => s.set({ selectedWp: i })}
                className={`grid grid-cols-[22px_1fr_64px_56px_20px] gap-1.5 px-2 py-1 text-xs items-center border-b border-line/50 cursor-default ${
                  s.selectedWp === i ? "bg-raised shadow-[inset_3px_0_var(--route)]" : ""
                }`}
              >
                <span className="num text-muted">{i}</span>
                <select className="input h-6 px-1" value={it.command} onChange={(e) => update(items.map((x, j) => (j === i ? withCommand(x, Number(e.target.value)) : x)))}>
                  {EDITOR_COMMANDS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {t(c.key)}
                    </option>
                  ))}
                  {!EDITOR_COMMANDS.some((c) => c.id === it.command) && <option value={it.command}>{t("plan.cmd.other", { id: it.command })}</option>}
                </select>
                {isNavWithPosition(it) || it.command === CMD.NAV_TAKEOFF ? (
                  <input
                    className="input h-6 px-1 num text-right"
                    type="number"
                    value={it.z}
                    onChange={(e) => patch(i, { z: Number(e.target.value) })}
                  />
                ) : (
                  <span />
                )}
                {it.command === CMD.NAV_LOITER_TIME || it.command === CMD.DO_CHANGE_SPEED ? (
                  <input
                    className="input h-6 px-1 num text-right"
                    type="number"
                    title={t(it.command === CMD.NAV_LOITER_TIME ? "plan.loiterSeconds" : "plan.speedMs")}
                    value={it.command === CMD.DO_CHANGE_SPEED ? it.param2 : it.param1}
                    onChange={(e) => patch(i, it.command === CMD.DO_CHANGE_SPEED ? { param2: Number(e.target.value) } : { param1: Number(e.target.value) })}
                  />
                ) : (
                  <span />
                )}
                <button className="text-dim hover:text-bad" onClick={(e) => (e.stopPropagation(), remove(i))} title={t("common.delete")}>
                  <X size={13} />
                </button>
              </div>
            ),
          )}
        </div>
        <div className="px-2 py-1.5 border-t border-line text-xs text-muted flex justify-between num">
          <span>{t("plan.items", { count: Math.max(0, items.length - 1) })}</span>
          <span>{t("plan.distance", { d: fmtDistance(total) })}</span>
        </div>
      </div>
    </div>
  );
}

/** ArduPilot expects item 0 to be home; make sure there is one. */
function ensureHome(items: MissionItem[]): MissionItem[] {
  if (items.length && items[0].frame === 0 && items[0].command === CMD.NAV_WAYPOINT) return items;
  const tel = live.t;
  const home: MissionItem = {
    seq: 0,
    frame: 0,
    command: CMD.NAV_WAYPOINT,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    x: tel?.home_lat ?? 0,
    y: tel?.home_lon ?? 0,
    z: 0,
  };
  return items.length ? renumber([home, ...items]) : [home];
}
