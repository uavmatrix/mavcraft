// Logs on the connected vehicle: list, download (selected or newest), erase.
// Shown on the Logs page under "On the vehicle".
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, LineChart, RefreshCw, Trash2 } from "lucide-react";
import { showsFolders } from "../../lib/device";
import { run } from "../../lib/actions";
import { openLog } from "../../lib/review";
import { refreshLibrary } from "../../lib/logLibrary";
import { fmtBytes, frac, newestFirst, openTools, tools, useTools, type LogEntry } from "../../lib/tools";
import { Bar, fmtTime, NeedVehicle, useHasVehicle } from "./common";
import { useApp, useVehicle } from "../../lib/store";
import { RemoteLogBar } from "./RemoteLogBar";

export function VehicleLogs() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  // ArduPilot ignores log requests while armed: list again once disarmed.
  const armedAp = useVehicle((v) => v.armed && v.firmware === "ardupilot", false);
  const [list, setList] = useState<LogEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);
  // Log ids are per vehicle and start again after an erase: the marks shown
  // are only those of downloads from this vehicle.
  const sysid = useVehicle((v) => v.sysid, 0);
  const progress = useTools((s) => (s.logsOwner === sysid ? s.logs : NONE));
  // Only the latest list request counts: an older one may be another vehicle's.
  const req = useRef(0);

  const refresh = async () => {
    const mine = ++req.current;
    setLoading(true);
    const l = await run(tools.logList());
    if (mine !== req.current) return false;
    setLoading(false);
    if (!l) return false;
    setList(newestFirst(l));
    const ids = new Set(l.filter((x) => x.size > 0).map((x) => x.id));
    setSel((s) => new Set([...s].filter((id) => ids.has(id))));
    return true;
  };

  // Another vehicle: its logs, not the last one's list and ticks.
  const shownFor = useRef(sysid);
  useEffect(() => {
    if (shownFor.current === sysid) return;
    shownFor.current = sysid;
    req.current++;
    setLoading(false);
    setList(null);
    setSel(new Set());
    setConfirmErase(false);
  }, [sysid]);
  useEffect(
    () => () => {
      req.current++; // a list arriving after the page closed is dropped
    },
    [],
  );

  useEffect(() => {
    if (has && !armedAp) void refresh();
  }, [has, armedAp, sysid]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = async (ids: number[]) => {
    if (!ids.length) return;
    setBusy(true);
    const s = useTools.getState();
    // Marks from another vehicle's downloads go: these ids are this one's.
    const cleared = s.logsOwner === sysid ? { ...s.logs } : {};
    ids.forEach((id) => delete cleared[id]);
    s.set({ logs: cleared, logsOwner: sysid });
    await run(tools.logDownload(ids));
    setBusy(false);
    void refreshLibrary();
    // A log that is no longer on the vehicle: show what is there now.
    const after = useTools.getState().logs;
    const gone = ids.filter((id) => after[id]?.gone);
    if (gone.length && (await refresh())) for (const id of gone) useApp.getState().toast("warn", t("tools.logs.gone", { id }));
  };

  const total = list?.reduce((a, l) => a + l.size, 0) ?? 0;
  // ArduPilot lists an empty log right after an erase: nothing to download.
  const real = list?.filter((l) => l.size > 0) ?? [];
  const allSel = real.length > 0 && real.every((l) => sel.has(l.id));
  const ardupilot = useVehicle((v) => v.firmware === "ardupilot", false);

  return (
    <div>
      {has && ardupilot && <RemoteLogBar />}
      <div className="flex items-center gap-2 px-3 h-9 border-b border-line">
        <span className="text-[11.5px] text-dim me-auto">{t("logLibrary.vehicleHelp")}</span>
        {has && (
          <>
            <button className="btn btn-ghost" title={t("tools.files.refresh")} onClick={refresh} disabled={busy || armedAp}>
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            </button>
            {busy ? (
              <button className="btn" onClick={() => void tools.logCancel()}>
                {t("common.cancel")}
              </button>
            ) : (
              <>
                <button className="btn" disabled={!real.length || armedAp} onClick={() => real.length && download([real[0].id])}>
                  <Download size={14} />
                  {t("tools.logs.newest")}
                </button>
                <button className="btn btn-primary" disabled={!sel.size || armedAp} onClick={() => download([...sel])}>
                  <Download size={14} />
                  {t("tools.logs.downloadN", { count: sel.size })}
                </button>
              </>
            )}
          </>
        )}
      </div>

      {!has ? (
        <NeedVehicle />
      ) : armedAp ? (
        <p className="px-3 py-3 text-[12px] text-dim">{t("tools.logs.disarmFirst")}</p>
      ) : list && list.length === 0 ? (
        <p className="px-3 py-3 text-[12px] text-dim">{t("tools.logs.none")}</p>
      ) : list ? (
        <>
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-[10.5px] text-dim text-start border-b border-line">
                <th className="w-8 px-3 py-1">
                  <input type="checkbox" className="accent-(--primary)" checked={allSel} disabled={!real.length} onChange={() => setSel(allSel ? new Set() : new Set(real.map((l) => l.id)))} />
                </th>
                <th className="font-normal py-1 w-14">{t("tools.logs.id")}</th>
                <th className="font-normal py-1 w-40">{t("tools.logs.date")}</th>
                <th className="font-normal py-1 text-end w-20 pe-3">{t("tools.files.size")}</th>
                <th className="font-normal py-1 px-3">{t("tools.logs.status")}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((l) => {
                const p = progress[l.id];
                const empty = l.size === 0;
                return (
                  <tr
                    key={l.id}
                    className={`border-b border-line/50 ${empty ? "text-dim" : "hover:bg-raised/50"}`}
                    onClick={() => !empty && setSel((s) => toggle(s, l.id))}
                  >
                    <td className="px-3 py-1">
                      <input
                        type="checkbox"
                        className="accent-(--primary)"
                        disabled={empty}
                        checked={sel.has(l.id)}
                        onChange={() => setSel((s) => toggle(s, l.id))}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </td>
                    <td className="py-1 num">{l.id}</td>
                    <td className="py-1 num text-muted">{fmtTime(l.time_utc)}</td>
                    <td className="py-1 num text-end pe-3">{fmtBytes(l.size)}</td>
                    <td className="py-1 px-3" onClick={(e) => e.stopPropagation()}>
                      {p?.path ? (
                        <span className="flex items-center gap-3">
                          {showsFolders ? (
                            <button className="flex items-center gap-1 text-ok hover:underline" title={p.path} onClick={() => run(tools.reveal(p.path!))}>
                              <Check size={12} /> {t("tools.logs.saved")}
                            </button>
                          ) : (
                            <span className="flex items-center gap-1 text-ok">
                              <Check size={12} /> {t("tools.logs.saved")}
                            </span>
                          )}
                          {/\.(bin|ulg)$/i.test(p.path) && (
                            <button
                              className="flex items-center gap-1 text-muted hover:text-fg"
                              onClick={() => {
                                void openTools("review");
                                void openLog(p.path!);
                              }}
                            >
                              <LineChart size={12} /> {t("review.title")}
                            </button>
                          )}
                        </span>
                      ) : p?.error ? (
                        <span className="text-bad text-[11px]" title={p.error}>
                          {t("tools.logs.failed")}
                        </span>
                      ) : p && p.total > 0 ? (
                        <Bar value={frac(p)} />
                      ) : empty ? (
                        <span className="text-[11px] text-dim" title={t("tools.logs.emptyHelp")}>
                          {t("tools.logs.empty")}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex items-center gap-3 px-3 py-2 text-[11px] text-dim">
            <span>{t("tools.logs.summary", { count: list.length, size: fmtBytes(total) })}</span>
            <span className="flex-1" />
            <button
              className={`btn h-6 text-[11px] ${confirmErase ? "btn-danger" : "btn-ghost"}`}
              onBlur={() => setConfirmErase(false)}
              onClick={async () => {
                if (!confirmErase) return setConfirmErase(true);
                setConfirmErase(false);
                const erased = await run(tools.logEraseAll().then(() => true), "tools.logs.erased");
                if (!erased) return;
                // The ids are reused by the next logs: nothing is downloaded or picked any more.
                setSel(new Set());
                forgetFinished();
                setTimeout(refresh, 800);
              }}
            >
              <Trash2 size={12} />
              {confirmErase ? t("tools.logs.eraseConfirm") : t("tools.logs.erase")}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

const NONE: Record<number, never> = {};

/** Drop the "Saved" and "Failed" marks; downloads still running keep their bar. */
function forgetFinished() {
  const s = useTools.getState();
  const keep = Object.fromEntries(Object.entries(s.logs).filter(([, p]) => !p.path && !p.error));
  s.set({ logs: keep });
}

function toggle(s: Set<number>, id: number) {
  const n = new Set(s);
  if (n.has(id)) n.delete(id);
  else n.add(id);
  return n;
}
