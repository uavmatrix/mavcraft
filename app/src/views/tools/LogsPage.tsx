// Onboard logs: list, download (selected or newest), erase, and the
// download-after-landing option.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, FolderOpen, LineChart, RefreshCw, Trash2 } from "lucide-react";
import { run } from "../../lib/actions";
import { inTauri } from "../../lib/core";
import { openLog } from "../../lib/review";
import { fmtBytes, frac, openTools, setAutoLogs, setLogDir, tools, useTools, type LogEntry, type LogSettings } from "../../lib/tools";
import { Bar, fmtTime, Header, NeedVehicle, useHasVehicle } from "./common";
import { useVehicle } from "../../lib/store";

export function LogsPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  // ArduPilot ignores log requests while armed: list again once disarmed.
  const armedAp = useVehicle((v) => v.armed && v.firmware === "ardupilot", false);
  const [list, setList] = useState<LogEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);
  const progress = useTools((s) => s.logs);

  const refresh = async () => {
    setLoading(true);
    const l = await run(tools.logList());
    setLoading(false);
    if (l) setList([...l].reverse()); // newest first
  };

  useEffect(() => {
    if (has && !armedAp) void refresh();
  }, [has, armedAp]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = async (ids: number[]) => {
    if (!ids.length) return;
    setBusy(true);
    const s = useTools.getState();
    const cleared = { ...s.logs };
    ids.forEach((id) => delete cleared[id]);
    s.set({ logs: cleared });
    await run(tools.logDownload(ids));
    setBusy(false);
  };

  const total = list?.reduce((a, l) => a + l.size, 0) ?? 0;
  const allSel = !!list?.length && list.every((l) => sel.has(l.id));

  return (
    <div>
      <Header title={t("tools.pages.logs")}>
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
                <button className="btn" disabled={!list?.length || armedAp} onClick={() => list?.length && download([list[0].id])}>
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
      </Header>

      <AutoSettings />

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
              <tr className="text-[10.5px] text-dim text-left border-b border-line">
                <th className="w-8 px-3 py-1">
                  <input type="checkbox" className="accent-(--primary)" checked={allSel} onChange={() => setSel(allSel ? new Set() : new Set(list.map((l) => l.id)))} />
                </th>
                <th className="font-normal py-1 w-14">{t("tools.logs.id")}</th>
                <th className="font-normal py-1 w-40">{t("tools.logs.date")}</th>
                <th className="font-normal py-1 text-right w-20 pr-3">{t("tools.files.size")}</th>
                <th className="font-normal py-1 px-3">{t("tools.logs.status")}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((l) => {
                const p = progress[l.id];
                return (
                  <tr key={l.id} className="border-b border-line/50 hover:bg-raised/50" onClick={() => setSel((s) => toggle(s, l.id))}>
                    <td className="px-3 py-1">
                      <input type="checkbox" className="accent-(--primary)" checked={sel.has(l.id)} onChange={() => setSel((s) => toggle(s, l.id))} onClick={(e) => e.stopPropagation()} />
                    </td>
                    <td className="py-1 num">{l.id}</td>
                    <td className="py-1 num text-muted">{fmtTime(l.time_utc)}</td>
                    <td className="py-1 num text-right pr-3">{fmtBytes(l.size)}</td>
                    <td className="py-1 px-3" onClick={(e) => e.stopPropagation()}>
                      {p?.path ? (
                        <span className="flex items-center gap-3">
                          <button className="flex items-center gap-1 text-ok hover:underline" title={p.path} onClick={() => run(tools.reveal(p.path!))}>
                            <Check size={12} /> {t("tools.logs.saved")}
                          </button>
                          {/\.(bin|ulg)$/i.test(p.path) && (
                            <button
                              className="flex items-center gap-1 text-muted hover:text-fg"
                              onClick={() => {
                                openTools("review");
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
                await run(tools.logEraseAll(), "tools.logs.erased");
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

function toggle(s: Set<number>, id: number) {
  const n = new Set(s);
  if (n.has(id)) n.delete(id);
  else n.add(id);
  return n;
}

/** Download after landing, and where logs go. */
function AutoSettings() {
  const { t } = useTranslation();
  const auto = useTools((s) => s.autoLogs);
  const [cfg, setCfg] = useState<LogSettings | null>(null);
  useEffect(() => {
    if (inTauri) void tools.logSettings().then(setCfg);
  }, []);
  return (
    <div className="px-3 py-2 border-b border-line flex flex-col gap-1.5">
      <label className="flex items-center gap-2 text-[12px] cursor-pointer">
        <input type="checkbox" className="accent-(--primary)" checked={auto} onChange={(e) => void setAutoLogs(e.target.checked)} />
        <span>{t("tools.logs.auto")}</span>
        <span className="text-[10.5px] text-dim">{t("tools.logs.autoHelp")}</span>
      </label>
      <div className="flex items-center gap-2 text-[11px] text-dim">
        <span>{t("tools.logs.folder")}</span>
        <button className="num text-muted hover:text-fg truncate max-w-[420px]" title={cfg?.dir} onClick={() => cfg && run(tools.reveal(cfg.dir))}>
          {cfg?.dir ?? "–"}
        </button>
        <button
          className="btn btn-ghost h-6 px-1.5 text-[11px]"
          onClick={async () => {
            const d = await run(tools.logPickDir());
            if (d) setCfg(await setLogDir(d));
          }}
        >
          <FolderOpen size={12} />
          {t("tools.logs.change")}
        </button>
        {cfg?.custom && (
          <button className="btn btn-ghost h-6 px-1.5 text-[11px]" onClick={async () => setCfg(await setLogDir(""))}>
            {t("tools.logs.reset")}
          </button>
        )}
      </div>
    </div>
  );
}
