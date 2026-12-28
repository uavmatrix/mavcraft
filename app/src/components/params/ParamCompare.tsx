// A parameter file next to the vehicle: what differs, ticked for writing,
// with calibration results, counters and read-only values held back unless
// asked for. Values from the other ArduPilot release's names are converted.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Search, Upload, X } from "lucide-react";
import { core, type Param } from "../../lib/core";
import { shownSysid } from "../../lib/fleet";
import { writeFileValues } from "../../lib/paramWrite";
import { useApp, vehicleSwitches } from "../../lib/store";
import { guard } from "../../lib/safety";
import { okOutsideRange } from "../../lib/paramRange";
import { countDiff, defaultPicks, diffParams, idLast, nowThere, type DiffRow, type DiffStatus, type ParamFile } from "../../lib/paramFile";
import { valueLabel, type Doc, type Docs } from "../../lib/paramDocs";
import { checkWrite, unitLabel } from "../../lib/px4";

export interface CompareProps {
  fileName: string;
  file: ParamFile;
  params: Record<string, Param>;
  docs: Docs | null;
  docOf: (name: string) => Doc | undefined;
  firmware?: string | null;
  canWrite: boolean;
  fmt: (v: number, name: string) => string;
  onClose: () => void;
}

const ORDER: DiffStatus[] = ["changed", "same", "fileOnly", "vehicleOnly"];

export function ParamCompare({ fileName, file, params, docs, docOf, firmware, canWrite, fmt, onClose }: CompareProps) {
  const { t } = useTranslation();
  const rows = useMemo(() => diffParams(file.values, params, docs, firmware), [file, params, docs, firmware]);
  const counts = useMemo(() => countDiff(rows), [rows]);
  const [show, setShow] = useState<Set<DiffStatus>>(() => new Set<DiffStatus>(["changed"]));
  const [held, setHeld] = useState(false);
  const [picks, setPicks] = useState<Set<string>>(() => defaultPicks(diffParams(file.values, params, docs, firmware)));
  const [q, setQ] = useState("");
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const stop = useRef(false);
  /** Reading the vehicle's list again after a write. */
  const [reading, setReading] = useState(false);

  /** The rows as they were when the list was read again, and for which drone. */
  const asked = useRef<{ rows: DiffRow[]; target: number | null; switches: number } | null>(null);

  // What the vehicle has only since the last write is ticked, like the first ones were.
  useEffect(() => {
    const a = asked.current;
    if (!a || a.target !== shownSysid() || a.switches !== vehicleSwitches.n) return;
    const add = defaultPicks(nowThere(a.rows, rows), held);
    if (!add.size) return;
    asked.current = null;
    setPicks((p) => new Set([...p, ...add]));
    useApp.getState().toast("warn", t("paramDocs.nowThere"));
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const query = q.trim().toUpperCase().replace(/\s+/g, "_");
  const shown = rows.filter((r) => show.has(r.status) && (!query || r.name.toUpperCase().includes(query) || !!r.fileName?.toUpperCase().includes(query)));
  const writable = (r: DiffRow) => r.status === "changed" && r.hold !== "readOnly" && !docOf(r.name)?.ro;
  const toWrite = idLast(
    rows.filter((r) => picks.has(r.name) && writable(r)),
    (r) => r.name,
  );
  const shownWritable = shown.filter(writable);
  const allShown = shownWritable.length > 0 && shownWritable.every((r) => picks.has(r.name));

  const toggle = (name: string) => {
    const next = new Set(picks);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setPicks(next);
  };
  const toggleShow = (s: DiffStatus) => {
    const next = new Set(show);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    setShow(next);
  };

  const write = async () => {
    const list = toWrite;
    if (!list.length) return;
    // The file goes to the drone it was compared with, also if another one
    // becomes active while it is confirmed or written.
    const target = shownSysid();
    const switches = vehicleSwitches.n;
    const values = list.map((r) => ({ name: r.name, value: r.file! }));
    if (!(await okOutsideRange(values, firmware, docOf, (n) => params[n]?.ptype))) return;
    await guard({ kind: "params", count: list.length }, async () => {
      stop.current = false;
      setProgress({ done: 0, total: list.length });
      const { ok, failed } = await writeFileValues(
        values,
        target,
        {
          switches,
          valid: (w) => [null, "unusual"].includes(checkWrite(firmware, docOf(w.name), w.value, params[w.name]?.ptype)),
          stopped: () => stop.current,
          onProgress: (done) => setProgress({ done, total: list.length }),
        },
      );
      const reboot = ok.some((n) => docOf(n)?.r);
      setProgress(null);
      const app = useApp.getState();
      app.toast(
        failed.length ? "warn" : "ok",
        failed.length
          ? t("paramDocs.writePartial", {
              ok: ok.length,
              failed: failed.length,
              names: failed.slice(0, 5).join(", "),
            })
          : t("params.writtenCount", { count: ok.length }),
      );
      if (reboot) app.toast("warn", t("paramDocs.rebootAfter"));
      // ArduPilot lists many settings only once another one is on (BATT_LOW_VOLT with
      // BATT_MONITOR), so what was only in the file may be there now.
      if (ok.length && counts.fileOnly && shownSysid() === target && vehicleSwitches.n === switches) {
        asked.current = { rows, target, switches };
        setReading(true);
        await core.refreshParams().catch(() => undefined);
        setReading(false);
      }
    });
  };

  return (
    <div className="flex-1 flex flex-col min-w-0">
      <div className="flex items-center gap-2 px-3 rail-pad-3 py-2 border-b border-line whitespace-nowrap [&_.btn]:shrink-0">
        <span className="text-[12px] text-fg truncate max-w-[260px]" title={fileName}>
          {fileName}
        </span>
        <div className="flex gap-1">
          {ORDER.map((s) => (
            <button
              key={s}
              onClick={() => toggleShow(s)}
              className={`px-2 py-[2px] rounded-sm text-[11px] border ${show.has(s) ? "border-primary/60 bg-primary/10 text-fg" : "border-line text-dim hover:text-fg"}`}
            >
              {t(`paramDocs.status.${s}`)} <span className="num">{counts[s]}</span>
            </button>
          ))}
        </div>
        <div className="relative w-[200px]">
          <Search size={13} className="absolute start-2 top-[7px] text-dim" />
          <input className="input w-full ps-7" placeholder={t("params.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted cursor-pointer" title={t("paramDocs.includeHeldHint")}>
          <input
            type="checkbox"
            className="accent-(--primary)"
            checked={held}
            onChange={(e) => {
              setHeld(e.target.checked);
              setPicks(defaultPicks(rows, e.target.checked));
            }}
          />
          {t("paramDocs.includeHeld")}
        </label>
        <span className="flex-1" />
        {file.bad.length > 0 && (
          <span className="text-[11px] text-warn">
            {t("paramDocs.badLines", {
              count: file.bad.length,
              lines: file.bad.slice(0, 5).join(", "),
            })}
          </span>
        )}
        {progress ? (
          <>
            <span className="text-xs text-warn num">
              {t("paramDocs.writing", {
                done: progress.done,
                total: progress.total,
              })}
            </span>
            <button className="btn" onClick={() => (stop.current = true)}>
              {t("paramDocs.stop")}
            </button>
          </>
        ) : (
          <button className="btn btn-primary" disabled={!canWrite || !toWrite.length || reading} onClick={() => void write()}>
            <Upload size={13} /> {t("paramDocs.writePicked", { count: toWrite.length })}
          </button>
        )}
        <button className="btn btn-ghost" onClick={onClose} title={t("paramDocs.close")}>
          <X size={13} />
        </button>
      </div>
      {shown.length === 0 ? (
        <div className="p-4 text-sm text-dim">
          <p>{counts.changed ? t("paramDocs.nothingShown") : counts.fileOnly ? t("paramDocs.fileOnlyLeft") : t("paramDocs.noDifferences")}</p>
          {!counts.changed && counts.fileOnly > 0 && <p className="mt-2 num text-[11.5px] text-muted select-text break-words">{rows.flatMap((r) => (r.status === "fileOnly" ? [r.name] : [])).join(", ")}</p>}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="rail-table w-full border-collapse text-[11.5px]">
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="text-start text-[10.5px] text-dim">
                <th className="font-medium ps-3 py-1.5 border-b border-line w-[30px]">
                  <input
                    type="checkbox"
                    className="accent-(--primary) align-middle"
                    title={t("params.selectShown")}
                    checked={allShown}
                    disabled={!shownWritable.length}
                    onChange={() => {
                      const next = new Set(picks);
                      for (const r of shownWritable) allShown ? next.delete(r.name) : next.add(r.name);
                      setPicks(next);
                    }}
                  />
                </th>
                <th className="font-medium px-3 py-1.5 border-b border-line w-[220px]">{t("params.name")}</th>
                <th className="font-medium px-3 py-1.5 border-b border-line w-[120px] text-end">{t("paramDocs.onVehicle")}</th>
                <th className="border-b border-line w-[20px]" />
                <th className="font-medium px-3 py-1.5 border-b border-line w-[120px]">{t("paramDocs.inFile")}</th>
                <th className="font-medium px-3 py-1.5 border-b border-line w-[60px]">{t("params.unit")}</th>
                <th className="font-medium px-3 py-1.5 border-b border-line">{t("params.description")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <CompareRow key={r.name} row={r} doc={docOf(r.name)} picked={picks.has(r.name)} writable={writable(r)} fmt={fmt} onToggle={toggle} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CompareRow({
  row: r,
  doc,
  picked,
  writable,
  fmt,
  onToggle,
}: {
  row: DiffRow;
  doc?: Doc;
  picked: boolean;
  writable: boolean;
  fmt: (v: number, name: string) => string;
  onToggle: (name: string) => void;
}) {
  const { t } = useTranslation();
  const changed = r.status === "changed";
  const label = (v: number) => {
    const l = valueLabel(doc, v);
    return l ? `${fmt(v, r.name)} · ${l}` : fmt(v, r.name);
  };
  return (
    <tr className={changed && picked ? "bg-primary/10 hover:bg-primary/15" : "hover:bg-raised/60"} style={{ contentVisibility: "auto", containIntrinsicSize: "24px" }}>
      <td className="ps-3 py-0.5 border-b border-line/40">
        <input type="checkbox" className="accent-(--primary) align-middle" disabled={!writable} checked={picked && writable} onChange={() => onToggle(r.name)} />
      </td>
      <td className="px-3 py-0.5 border-b border-line/40 num select-text">
        <span className={changed ? "text-fg" : "text-muted"}>{r.name}</span>
        {r.fileName && (
          <span
            className="text-dim"
            title={t("paramDocs.renamedHint", {
              name: r.fileName,
              value: r.fileRaw,
            })}
          >
            {" "}
            ← {r.fileName}
          </span>
        )}
      </td>
      <td className="px-3 py-0.5 border-b border-line/40 num text-end text-muted truncate max-w-[120px]">{r.vehicle === undefined ? "—" : label(r.vehicle)}</td>
      <td className="border-b border-line/40 text-dim">{changed && <ArrowRight size={11} />}</td>
      <td className={`px-3 py-0.5 border-b border-line/40 num truncate max-w-[120px] ${changed ? "text-warn" : "text-muted"}`}>{r.file === undefined ? "—" : label(r.file)}</td>
      <td className="px-3 py-0.5 border-b border-line/40 text-dim">{unitLabel(doc?.u)}</td>
      <td className="px-3 py-0.5 border-b border-line/40 text-muted max-w-0 truncate" title={doc?.l ?? doc?.s}>
        {r.hold && <span className="me-1.5 px-1 rounded-sm bg-raised text-dim text-[10.5px]">{t(`paramDocs.hold.${r.hold}`)}</span>}
        {r.status === "fileOnly" && <span className="me-1.5 text-dim">{t("paramDocs.notOnVehicle")}</span>}
        {doc?.s ?? ""}
        {doc?.r ? <span className="text-warn"> · {t("params.reboot")}</span> : null}
      </td>
    </tr>
  );
}
