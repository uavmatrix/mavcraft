// Install firmware: find the board (reboot to bootloader over USB, or plug
// in), pick an official ArduPilot or PX4 build or a local file, flash.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Cpu, FileUp, Search, Usb } from "lucide-react";
import { errorText, run } from "../../lib/actions";
import { useApp } from "../../lib/store";
import { fmtBytes, frac, tools, useTools, type BootloaderBoard, type Channel, type FirmwareChoice, type ImageInfo, type VehicleBoard } from "../../lib/tools";
import { Step } from "../setup/common";
import { Bar, Header } from "./common";

type Ap = "ardupilot" | "px4";
const VEHICLES = ["Copter", "Plane", "Rover", "Sub", "Heli"];

export function FirmwarePage() {
  const { t } = useTranslation();
  const vehicleSeen = useApp((s) => s.vehicleSeen && !s.vehicleLost);
  const vehicleFw = useApp((s) => s.t?.firmware);
  const st = useTools();
  const [vehicle, setVehicle] = useState<VehicleBoard | null>(null);
  const [board, setBoard] = useState<BootloaderBoard | null>(null);
  const [ap, setAp] = useState<Ap>(vehicleFw === "px4" ? "px4" : "ardupilot");
  const [channel, setChannel] = useState<Channel>("stable");
  const [kind, setKind] = useState("Copter");
  const [filter, setFilter] = useState("");
  const [choices, setChoices] = useState<FirmwareChoice[] | null>(null);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ url?: string; file?: string; label: string } | null>(null);
  const [fileInfo, setFileInfo] = useState<ImageInfo | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [flashing, setFlashing] = useState(false);

  // The connected vehicle tells us its board id (no bootloader needed to list firmware).
  useEffect(() => {
    if (vehicleSeen) void tools.boardInfo().then(setVehicle, () => setVehicle(null));
  }, [vehicleSeen]);

  const boardId = board?.board_id ?? (vehicle && vehicle.board_id > 0 ? vehicle.board_id : null);

  const loadList = async (which: Ap = ap) => {
    setListing(true);
    setListError(null);
    try {
      setChoices(await tools.fwList(which, boardId ?? 0));
    } catch (e) {
      setListError(errorText(e));
      setChoices(null);
    } finally {
      setListing(false);
      useTools.getState().set({ fwDownload: null });
    }
  };

  useEffect(() => {
    if (boardId !== null || ap === "px4") void loadList();
  }, [boardId, ap]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    if (!choices) return [];
    const q = filter.trim().toLowerCase();
    return choices
      .filter((c) => c.channel === channel)
      .filter((c) => (ap === "ardupilot" ? c.vehicle === kind : true))
      .filter((c) => !q || c.platform.toLowerCase().includes(q))
      .sort((a, b) => Number(b.board_id === boardId) - Number(a.board_id === boardId))
      .slice(0, 200);
  }, [choices, channel, kind, filter, ap, boardId]);

  const detect = async () => {
    setResult(null);
    try {
      setBoard(await tools.fwDetect(30));
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      useTools.getState().set({ fwSearching: false });
    }
  };

  const install = async () => {
    if (!pick) return;
    setResult(null);
    setFlashing(true);
    try {
      if (!board) setBoard(await tools.fwDetect(30));
      useTools.getState().set({ fwSearching: false });
      const info = await tools.fwFlash({ url: pick.url, file: pick.file });
      setBoard(null);
      setResult({ ok: true, text: t("tools.fw.done", { what: info.summary || pick.label }) });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setFlashing(false);
      useTools.getState().set({ fw: null, fwDownload: null, fwSearching: false });
    }
  };

  const step1 = board ? "done" : "now";
  const step2 = pick ? "done" : board || boardId !== null ? "now" : "todo";

  return (
    <div className="pb-8">
      <Header title={t("tools.pages.firmware")} />
      <div className="max-w-[760px]">
        <ol className="px-3 py-2">
          <Step n={1} state={step1}>
            {t("tools.fw.step1")}
          </Step>
          <Step n={2} state={step2}>
            {t("tools.fw.step2")}
          </Step>
          <Step n={3} state={pick ? "now" : "todo"}>
            {t("tools.fw.step3")}
          </Step>
        </ol>

        {/* 1. Board */}
        <section className="mx-3 mb-3 border border-line rounded-lg">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-line">
            <Cpu size={14} className="text-primary" />
            <h3 className="text-[12px] font-semibold mr-auto">{t("tools.fw.board")}</h3>
            {board ? (
              <button className="btn btn-ghost h-6 text-[11px]" onClick={() => void tools.fwCancel().then(() => setBoard(null))}>
                {t("tools.fw.leaveBootloader")}
              </button>
            ) : (
              <button className="btn" disabled={st.fwSearching || flashing} onClick={detect}>
                <Usb size={14} />
                {st.fwSearching ? t("tools.fw.searching") : t("tools.fw.find")}
              </button>
            )}
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 px-3 py-2 text-[11.5px]">
            {board ? (
              <>
                <span className="text-dim">{t("tools.fw.port")}</span>
                <span className="num">{board.port}</span>
                <span className="text-dim">{t("tools.fw.boardId")}</span>
                <span className="num">{board.board_id}</span>
                <span className="text-dim">{t("tools.fw.flash")}</span>
                <span className="num">{fmtBytes(board.flash_size)}</span>
                <span className="text-dim">{t("tools.fw.blRev")}</span>
                <span className="num">{board.bl_rev}</span>
              </>
            ) : vehicle ? (
              <>
                <span className="text-dim">{t("tools.fw.running")}</span>
                <span className="num">
                  {t(`firmware.${vehicleFw ?? "generic"}`)} {vehicle.version} {vehicle.git && <span className="text-dim">({vehicle.git})</span>}
                </span>
                <span className="text-dim">{t("tools.fw.boardId")}</span>
                <span className="num">{vehicle.board_id || "–"}</span>
              </>
            ) : null}
            <span className="col-span-2 text-[10.5px] text-dim pt-1">{st.fwSearching ? t("tools.fw.plugIn") : t("tools.fw.findHelp")}</span>
          </div>
        </section>

        {/* 2. Firmware */}
        <section className="mx-3 mb-3 border border-line rounded-lg">
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line">
            <div className="seg">
              {(["ardupilot", "px4"] as Ap[]).map((a) => (
                <button key={a} data-on={ap === a} onClick={() => (setAp(a), setPick(null))}>
                  {t(`firmware.${a}`)}
                </button>
              ))}
            </div>
            <div className="seg">
              {(["stable", "beta", "dev"] as Channel[])
                .filter((c) => ap === "ardupilot" || c !== "dev")
                .map((c) => (
                  <button key={c} data-on={channel === c} onClick={() => setChannel(c)}>
                    {t(`tools.fw.channel.${c}`)}
                  </button>
                ))}
            </div>
            {ap === "ardupilot" && (
              <div className="seg">
                {VEHICLES.map((v) => (
                  <button key={v} data-on={kind === v} onClick={() => setKind(v)}>
                    {t(`tools.fw.vehicle.${v}`)}
                  </button>
                ))}
              </div>
            )}
            <span className="flex-1" />
            <div className="relative">
              <Search size={12} className="absolute left-2 top-2 text-dim" />
              <input className="input pl-6 w-36" placeholder={t("tools.fw.filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
            <button
              className="btn"
              onClick={async () => {
                const r = await run(tools.fwPickFile());
                if (r) {
                  setPick({ file: r[0], label: r[0].split(/[\\/]/).pop() ?? r[0] });
                  setFileInfo(r[1]);
                }
              }}
            >
              <FileUp size={14} />
              {t("tools.fw.localFile")}
            </button>
          </div>

          {st.fwDownload && !flashing && (
            <div className="px-3 py-1.5 border-b border-line">
              <Bar value={frac(st.fwDownload)} label={t("tools.fw.manifest")} />
            </div>
          )}

          <div className="max-h-[260px] overflow-y-auto">
            {ap === "ardupilot" && boardId === null ? (
              <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.needBoard")}</p>
            ) : listing ? (
              <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.loading")}</p>
            ) : listError ? (
              <p className="px-3 py-3 text-[12px] text-bad">
                {listError}{" "}
                <button className="underline" onClick={() => loadList()}>
                  {t("tools.fw.retry")}
                </button>
              </p>
            ) : shown.length === 0 ? (
              <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.noneFor")}</p>
            ) : (
              <table className="w-full text-[12px]">
                <tbody>
                  {shown.map((c) => {
                    const on = pick?.url === c.url;
                    const match = boardId !== null && c.board_id === boardId;
                    return (
                      <tr
                        key={c.url}
                        onClick={() => (setPick({ url: c.url, label: `${c.platform} ${c.version}` }), setFileInfo(null))}
                        className={`border-b border-line/50 cursor-default ${on ? "bg-primary-soft" : "hover:bg-raised/50"}`}
                      >
                        <td className="px-3 py-1 w-5">
                          <span className={`inline-block w-2.5 h-2.5 rounded-full border ${on ? "bg-primary border-primary" : "border-line"}`} />
                        </td>
                        <td className="py-1 num">{c.platform}</td>
                        <td className="py-1 text-muted">{ap === "ardupilot" ? t(`tools.fw.vehicle.${c.vehicle}`, { defaultValue: c.vehicle }) : ""}</td>
                        <td className="py-1 num">{c.version}</td>
                        <td className="py-1 pr-3 text-right">{match && <span className="text-[10px] text-ok">{t("tools.fw.matches")}</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* 3. Install */}
        <section className="mx-3 border border-line rounded-lg px-3 py-2.5 flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0 text-[12px]">
              {pick ? (
                <>
                  <span className="text-dim">{t("tools.fw.selected")}</span> <span className="num">{pick.label}</span>
                  {fileInfo && (
                    <span className="text-dim">
                      {" "}
                      · {t("tools.fw.forBoard", { id: fileInfo.board_id })} · {fmtBytes(fileInfo.size)}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-dim">{t("tools.fw.pickFirst")}</span>
              )}
            </div>
            <button className="btn btn-primary" disabled={!pick || flashing} onClick={install}>
              {t("tools.fw.install")}
            </button>
          </div>
          {flashing && (
            <div className="flex flex-col gap-1">
              {st.fwSearching && <p className="text-[11.5px] text-warn">{t("tools.fw.plugIn")}</p>}
              {st.fwDownload && <Bar value={frac(st.fwDownload)} label={t("tools.fw.downloading")} />}
              {st.fw && <Bar value={frac(st.fw)} label={t(`tools.fw.stage.${st.fw.stage}`)} />}
              <p className="text-[11px] text-warn">{t("tools.fw.dontUnplug")}</p>
            </div>
          )}
          {result && <p className={`text-[12px] ${result.ok ? "text-ok" : "text-bad"}`}>{result.text}</p>}
        </section>
      </div>
    </div>
  );
}
