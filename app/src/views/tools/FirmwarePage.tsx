// Install firmware: find the board (reboot to bootloader over USB, or plug
// in), pick an official ArduPilot or PX4 build or a local file, flash.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Circle, Cpu, FileUp, Loader2, RotateCcw, Search, Usb, Unplug, Zap } from "lucide-react";
import { errorText, run } from "../../lib/actions";
import { useVehicleLink } from "../../lib/fleet";
import { useApp } from "../../lib/store";
import { FW_FINAL, fmtBytes, frac, installSteps, linkIsUsb, FW_VEHICLES, fwVehicleOf, rankChoices, tools, useTools, type BootloaderBoard, type Channel, type FirmwareChoice, type Fit, type FwVehicle, type ImageInfo, type InstallStep } from "../../lib/tools";
import { isCoreError } from "../../lib/core";
import { Step } from "../setup/common";
import { Bar, Header } from "./common";
import { DfuPanel } from "./DfuPanel";

type Ap = "ardupilot" | "px4";

export function FirmwarePage() {
  const { t } = useTranslation();
  const vehicleSeen = useApp((s) => s.vehicleSeen && !s.vehicleLost);
  const vehicleFw = useApp((s) => s.t?.firmware);
  // The link of the vehicle in use. Other vehicles' links say nothing about its board.
  const vehicleLink = useVehicleLink();
  const linkUrl = useApp((s) => s.connected && !s.demo) ? vehicleLink : null;
  const st = useTools();
  const [board, setBoard] = useState<BootloaderBoard | null>(null);
  const [ap, setAp] = useState<Ap>(vehicleFw === "px4" ? "px4" : "ardupilot");
  const [channel, setChannel] = useState<Channel>("stable");
  // The build for the connected vehicle's type, until the user picks another.
  const vehicleKind = useApp((s) => (s.vehicleSeen ? fwVehicleOf(s.t?.class, s.t?.mav_type) : null));
  const [kind, setKind] = useState<FwVehicle>(vehicleKind ?? "Copter");
  const picked = useRef({ ap: false, kind: false });
  const [filter, setFilter] = useState("");
  // The list belongs to one autopilot: another's builds must never show, or be
  // preselected, while the new list is still on its way.
  const [loaded, setLoaded] = useState<{ ap: Ap; list: FirmwareChoice[] } | null>(null);
  const choices = loaded?.ap === ap ? loaded.list : null;
  const turn = useRef(0);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  // `auto`: preselected for the detected board, replaced when the list changes.
  const [pick, setPick] = useState<{ url?: string; file?: string; label: string; auto?: boolean } | null>(null);
  const [fileInfo, setFileInfo] = useState<ImageInfo | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string; retry?: boolean } | null>(null);
  const [flashing, setFlashing] = useState(false);
  const [detecting, setDetecting] = useState(false);
  // Shape of the running install (fixed when it starts).
  const [run0, setRun0] = useState<{ fromUrl: boolean; reconnect: boolean } | null>(null);
  // DFU mode: boards without an ArduPilot/PX4 bootloader (new, bricked, Betaflight).
  const [dfuMode, setDfuMode] = useState(false);

  // Leaving the page lets go of the USB port: stop a search and send a board
  // waiting in its bootloader back to its firmware (never mid-flash).
  const busy = useRef({ board: false, flashing: false });
  busy.current = { board: !!board, flashing };
  useEffect(
    () => () => {
      const b = busy.current;
      if (!b.flashing && (b.board || useTools.getState().fwSearching)) void tools.fwCancel();
    },
    [],
  );

  // The connected vehicle tells us its board (no bootloader needed to list
  // firmware). Kept between visits; asked again for another vehicle or link, with retries.
  const sysid = useApp((s) => s.t?.sysid);
  const linkKey = `${vehicleLink ?? ""}|${sysid ?? ""}`;
  const cached = st.fwVehicle;
  const vehicle = cached && cached.link === linkKey ? cached.info : null;
  useEffect(() => {
    if (!vehicleSeen || sysid === undefined || vehicle) return;
    let stop = false;
    void (async () => {
      for (let i = 0; i < 3 && !stop; i++) {
        try {
          const info = await tools.boardInfo();
          if (!stop) useTools.getState().set({ fwVehicle: { link: linkKey, info } });
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [vehicleSeen, sysid, linkKey, vehicle]);

  const boardId = board?.board_id ?? (vehicle && vehicle.board_id > 0 ? vehicle.board_id : null);
  // What the board calls itself: the bootloader's USB name, else the banner of the running firmware.
  const boardName = board?.usb_product ?? (vehicle?.board_id === boardId ? vehicle?.board_name : null) ?? null;
  // Over UDP/TCP (or with no link) the board can't be rebooted into its bootloader from here.
  const overNetwork = !!linkUrl && !linkIsUsb(linkUrl);
  // An INAV or Betaflight board has the chip's own bootloader only: Find board and Install never see it.
  const mspBoard = !!linkUrl && vehicleSeen && !board && (vehicleFw === "inav" || vehicleFw === "betaflight");
  const linkKind = linkUrl?.split(":")[0].replace(/(in|out)$/, "").toUpperCase() ?? "";

  const loadList = async (which: Ap = ap) => {
    // Only the latest request counts: a slow one must not replace a newer list.
    const mine = ++turn.current;
    setListing(true);
    setListError(null);
    try {
      const list = await tools.fwList(which, boardId ?? 0);
      if (mine === turn.current) setLoaded({ ap: which, list });
    } catch (e) {
      if (mine !== turn.current) return;
      setListError(errorText(e));
      setLoaded(null);
    } finally {
      if (mine === turn.current) {
        setListing(false);
        useTools.getState().set({ fwDownload: null });
      }
    }
  };

  useEffect(() => {
    if (boardId !== null || ap === "px4") void loadList();
  }, [boardId, ap]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    if (!choices) return [];
    const q = filter.trim().toLowerCase();
    const list = choices
      .filter((c) => c.channel === channel)
      .filter((c) => (ap === "ardupilot" ? c.vehicle === kind : true))
      .filter((c) => !q || c.platform.toLowerCase().includes(q));
    return rankChoices(list, boardId, boardName ? [boardName] : []).slice(0, 200);
  }, [choices, channel, kind, filter, ap, boardId, boardName]);

  // The label names the vehicle: the same board and version exist for each type.
  const buildLabel = (c: FirmwareChoice) => [c.autopilot === "ardupilot" && t(`tools.fw.vehicle.${c.vehicle}`, { defaultValue: c.vehicle }), c.platform, c.version].filter(Boolean).join(" ");

  const recommended = shown.find((x) => x.fit === "recommended")?.c ?? null;
  const sameIdCount = shown.filter((x) => x.fit !== "other").length;

  // Preselect the build for the detected board, unless the user picked one.
  useEffect(() => {
    if (pick && !pick.auto) return;
    if (recommended) {
      if (pick?.url !== recommended.url) {
        setPick({ url: recommended.url, label: buildLabel(recommended), auto: true });
        setFileInfo(null);
      }
    } else if (pick) setPick(null);
  }, [recommended]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another type or channel on show: a build picked from the old list isn't in
  // sight any more, so it goes. A local file stays.
  const dropPick = () => {
    if (pick?.url) setPick(null);
  };
  const showAp = (a: Ap) => {
    if (a === ap) return;
    setAp(a);
    if (a === "px4" && channel === "dev") setChannel("stable"); // PX4 has no such tab
    dropPick();
  };
  const showKind = (v: FwVehicle) => {
    if (v === kind) return;
    setKind(v);
    dropPick();
  };
  // Follow the connected vehicle. Kept when it goes away: it restarts into its
  // bootloader, and another vehicle that takes its place says nothing about the board.
  const boardAway = detecting || !!board || flashing;
  useEffect(() => {
    if (vehicleKind && !picked.current.kind && !boardAway) showKind(vehicleKind);
  }, [vehicleKind, boardAway]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!picked.current.ap && !boardAway && (vehicleFw === "px4" || vehicleFw === "ardupilot")) showAp(vehicleFw);
  }, [vehicleFw, boardAway]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sent here for one type (Setup › Antenna tracker). Not while a drone is on
  // USB: Install would write it to that drone.
  const want = st.fwWant;
  useEffect(() => {
    if (!want) return;
    useTools.getState().set({ fwWant: null });
    if (boardAway || linkIsUsb(linkUrl)) return;
    picked.current = { ap: true, kind: true };
    showAp("ardupilot");
    showKind(want);
  }, [want]); // eslint-disable-line react-hooks/exhaustive-deps

  const resetLive = () => useTools.getState().set({ fw: null, fwDownload: null, fwSearching: false, fwPhase: null, fwRetry: null });

  const detect = async (waitS = 30, passive = false) => {
    setDetecting(true);
    setResult(null);
    resetLive();
    try {
      setBoard(await tools.fwDetect(waitS, passive));
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setDetecting(false);
      resetLive();
    }
  };

  const install = async () => {
    if (!pick) return;
    setResult(null);
    resetLive();
    setRun0({ fromUrl: !!pick.url, reconnect: !board && linkIsUsb(linkUrl) });
    setFlashing(true);
    try {
      // The core downloads first, then finds the board (restarting it into
      // its bootloader over USB), writes, verifies and retries on its own.
      const info = await tools.fwFlash({ url: pick.url, file: pick.file, waitS: 30 });
      setBoard(null);
      useTools.getState().set({ fwVehicle: null });
      setResult({ ok: true, text: t("tools.fw.done", { what: info.summary || pick.label }) });
    } catch (e) {
      const code = isCoreError(e) ? e.code : "";
      // The wrong file for the board: it waits in its bootloader for another one.
      if (code === "fw_wrong_board" || code === "fw_too_big" || code === "fw_external_flash") setBoard(await tools.fwDetect(1).catch(() => null));
      else setBoard(null);
      setResult({ ok: false, text: errorText(e), retry: !FW_FINAL.has(code) || code === "fw_cancelled" });
    } finally {
      setFlashing(false);
      resetLive();
    }
  };

  // DFU writes through the chip's ROM: let go of a board held in its bootloader first.
  const openDfu = () => {
    if (board) void tools.fwCancel().then(() => setBoard(null));
    setResult(null);
    setDfuMode(true);
  };

  // Found means the board id is known: a running firmware that reports none
  // (SITL, some non-ArduPilot autopilots) still needs Find board.
  const step1 = boardId !== null ? "done" : "now";
  const searchText =
    st.fwPhase?.phase === "reboot"
      ? t("tools.fw.live.rebooting")
      : st.fwPhase?.left_s != null
        ? `${t("tools.fw.live.waiting", { s: st.fwPhase.left_s })}. ${t("tools.fw.plugIn")}`
        : t("tools.fw.plugIn");
  const fitLabel: Record<Fit, string> = {
    recommended: t("tools.fw.recommended"),
    variant: t("tools.fw.variant"),
    sameId: t("tools.fw.sameId"),
    other: "",
  };
  const step2 = pick ? "done" : board || boardId !== null ? "now" : "todo";

  return (
    <div className="pb-8">
      <Header title={t("tools.pages.firmware")}>
        {!dfuMode && (
          <button className="btn btn-ghost h-7 text-[11.5px]" disabled={flashing || st.fwSearching} onClick={openDfu} title={t("tools.dfu.openHelp")}>
            <Zap size={13} />
            {t("tools.dfu.open")}
          </button>
        )}
      </Header>
      {dfuMode ? (
        <DfuPanel
          kind={kind}
          onBack={() => setDfuMode(false)}
          onBootloader={(autopilot) => {
            // The new bootloader waits for firmware: find it and carry on
            // here. Only look: never restart or drop a connected vehicle.
            setDfuMode(false);
            picked.current.ap = true;
            setAp(autopilot);
            setPick(null);
            void detect(20, true);
          }}
        />
      ) : (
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
            <h3 className="text-[12px] font-semibold me-auto">{t("tools.fw.board")}</h3>
            {board ? (
              <button className="btn btn-ghost h-6 text-[11px]" onClick={() => void tools.fwCancel().then(() => setBoard(null))}>
                {t("tools.fw.leaveBootloader")}
              </button>
            ) : (
              <div className="flex gap-1.5">
                {st.fwSearching && !flashing && (
                  <button className="btn btn-ghost h-6 text-[11px]" onClick={() => void tools.fwCancel()}>
                    {t("tools.fw.cancel")}
                  </button>
                )}
                <button className="btn" disabled={st.fwSearching || flashing} onClick={() => void detect()}>
                  <Usb size={14} />
                  {st.fwSearching ? t("tools.fw.searching") : t("tools.fw.find")}
                </button>
              </div>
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
                {board.usb_product && (
                  <>
                    <span className="text-dim">{t("tools.fw.boardName")}</span>
                    <span className="num">{board.usb_product}</span>
                  </>
                )}
              </>
            ) : vehicle ? (
              <>
                <span className="text-dim">{t("tools.fw.running")}</span>
                <span className="num">
                  {t(`firmware.${vehicleFw ?? "generic"}`)} {vehicle.version} {vehicle.git && <span className="text-dim">({vehicle.git})</span>}
                </span>
                <span className="text-dim">{t("tools.fw.boardId")}</span>
                <span className="num">{vehicle.board_id || "–"}</span>
                {vehicle.board_name && (
                  <>
                    <span className="text-dim">{t("tools.fw.boardName")}</span>
                    <span className="num">{vehicle.board_name}</span>
                  </>
                )}
              </>
            ) : null}
            {flashing ? (
              <span className="col-span-2 text-[10.5px] text-dim pt-1">{t("tools.fw.seeBelow")}</span>
            ) : mspBoard && !st.fwSearching ? (
              <div className="col-span-2 flex items-center gap-2 mt-1 px-2 py-1.5 rounded-sm bg-warn/10 text-[11.5px] text-warn">
                <Zap size={13} className="shrink-0" />
                <span className="flex-1">{t("tools.fw.mspBoard", { firmware: t(`firmware.${vehicleFw}`) })}</span>
                <button className="btn shrink-0" onClick={openDfu}>
                  {t("tools.dfu.open")}
                </button>
              </div>
            ) : overNetwork && !board ? (
              <p className="col-span-2 flex items-start gap-1.5 mt-1 px-2 py-1.5 rounded-sm bg-warn/10 text-[11.5px] text-warn">
                <Unplug size={13} className="shrink-0 mt-px" />
                <span>{st.fwSearching ? searchText : t("tools.fw.usbOnly", { link: linkKind })}</span>
              </p>
            ) : (
              <span className={`col-span-2 text-[10.5px] pt-1 ${st.fwSearching ? "text-warn" : "text-dim"}`}>{st.fwSearching ? searchText : vehicle && !board ? t("tools.fw.fromLink") : t("tools.fw.findHelp")}</span>
            )}
          </div>
        </section>

        {/* 2. Firmware */}
        <section className="mx-3 mb-3 border border-line rounded-lg">
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line">
            <div className="seg">
              {(["ardupilot", "px4"] as Ap[]).map((a) => (
                <button key={a} data-on={ap === a} onClick={() => {
                    picked.current.ap = true;
                    if (a !== ap) setPick(null);
                    showAp(a);
                  }}>
                  {t(`firmware.${a}`)}
                </button>
              ))}
            </div>
            <div className="seg">
              {(["stable", "beta", "dev"] as Channel[])
                .filter((c) => ap === "ardupilot" || c !== "dev")
                .map((c) => (
                  <button key={c} data-on={channel === c} onClick={() => c !== channel && (setChannel(c), dropPick())}>
                    {t(`tools.fw.channel.${c}`)}
                  </button>
                ))}
            </div>
            {ap === "ardupilot" && (
              <div className="seg">
                {FW_VEHICLES.map((v) => (
                  <button key={v} data-on={kind === v} onClick={() => {
                      picked.current.kind = true;
                      showKind(v);
                    }}>
                    {t(`tools.fw.vehicle.${v}`)}
                  </button>
                ))}
              </div>
            )}
            <span className="flex-1" />
            <div className="relative">
              <Search size={12} className="absolute start-2 top-2 text-dim" />
              <input className="input ps-6 w-36" placeholder={t("tools.fw.filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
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
                {/* The error text says "press Try again": name the button that way. */}
                <button className="underline" onClick={() => loadList()}>
                  {t("tools.fw.tryAgain")}
                </button>
              </p>
            ) : shown.length === 0 ? (
              <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.noneFor")}</p>
            ) : (
              <table className="w-full text-[12px]">
                <tbody>
                  {shown.map(({ c, fit }) => {
                    const on = pick?.url === c.url;
                    return (
                      <tr
                        key={c.url}
                        onClick={() => (setPick({ url: c.url, label: buildLabel(c) }), setFileInfo(null))}
                        className={`border-b border-line/50 cursor-default ${on ? "bg-primary-soft" : "hover:bg-raised/50"}`}
                      >
                        <td className="px-3 py-1 w-5">
                          <span className={`inline-block w-2.5 h-2.5 rounded-full border ${on ? "bg-primary border-primary" : "border-line"}`} />
                        </td>
                        <td className={`py-1 num ${fit === "sameId" && recommended ? "text-muted" : ""}`}>{c.platform}</td>
                        <td className="py-1 text-muted">{ap === "ardupilot" ? t(`tools.fw.vehicle.${c.vehicle}`, { defaultValue: c.vehicle }) : ""}</td>
                        <td className="py-1 num">{c.version}</td>
                        <td className="py-1 pe-3 text-end">
                          {fit !== "other" && (
                            <span className={`text-[10px] ${fit === "recommended" ? "text-ok font-semibold" : "text-dim"}`}>{fitLabel[fit]}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
          {ap === "ardupilot" && boardId !== null && sameIdCount > 1 && !listing && !listError && (
            <p className="px-3 py-1.5 border-t border-line text-[11px] text-dim">
              {recommended
                ? t("tools.fw.recommendedHelp", { name: recommended.platform })
                : boardName
                  ? t("tools.fw.unknownName", { name: boardName, id: boardId })
                  : t("tools.fw.manyTargets", { id: boardId })}
            </p>
          )}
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
            <button className="btn btn-primary" disabled={!pick || flashing} onClick={install} title={overNetwork && !board ? t("tools.fw.usbOnly", { link: linkKind }) : undefined}>
              {overNetwork && !board ? <Usb size={14} /> : null}
              {flashing ? t("tools.fw.installing") : overNetwork && !board ? t("tools.fw.installUsb") : t("tools.fw.install")}
            </button>
          </div>
          {pick && !flashing && !result && (
            <p className="text-[11px] text-dim">{board ? t("tools.fw.readyHeld") : linkIsUsb(linkUrl) ? t("tools.fw.readyUsb") : t("tools.fw.installUsbHelp")}</p>
          )}
          {flashing && run0 && <InstallProgress fromUrl={run0.fromUrl} reconnect={run0.reconnect} />}
          {result && (
            <div className={`flex items-start gap-2 text-[12px] ${result.ok ? "text-ok" : "text-bad"}`}>
              <p className="flex-1">{result.text}</p>
              {!result.ok && result.retry && pick && (
                <button className="btn h-6 text-[11px]" onClick={install}>
                  <RotateCcw size={12} />
                  {t("tools.fw.tryAgain")}
                </button>
              )}
            </div>
          )}
        </section>
        <p className="mx-3 mt-2 text-[11px] text-dim">
          {t("tools.dfu.hint")}{" "}
          <button className="text-primary underline" disabled={flashing || st.fwSearching} onClick={openDfu}>
            {t("tools.dfu.open")}
          </button>
        </p>
      </div>
      )}
    </div>
  );
}

const STEP_ICON = { done: Check, now: Loader2, todo: Circle } as const;

/** Live install status: every step, the one running, progress and what to do. */
export function InstallProgress({ fromUrl, reconnect, dfu = false }: { fromUrl: boolean; reconnect: boolean; dfu?: boolean }) {
  const { t } = useTranslation();
  const st = useTools();
  const steps = installSteps({ phase: st.fwPhase?.phase ?? null, stage: st.fw?.stage ?? null, fromUrl, reconnect, finished: false });
  const now = steps.find((s) => s.state === "now")?.key;
  // Writing has started once erase begins: from there the board must stay plugged in.
  const committed = now === "erase" || now === "program" || now === "verify" || now === "restart";
  const searching = st.fwPhase?.phase === "search";
  const rebooting = st.fwPhase?.phase === "reboot";
  const left = st.fwPhase?.left_s ?? null;

  const label = (k: InstallStep) => {
    if (k === "board" && now === "board") {
      if (rebooting) return t("tools.fw.live.rebooting");
      if (searching && dfu) return left !== null ? t("tools.dfu.waiting", { s: left }) : t("tools.fw.live.waitingNoTime");
      if (searching) return left !== null ? t("tools.fw.live.waiting", { s: left }) : t("tools.fw.live.waitingNoTime");
    }
    return t(`tools.fw.live.${k}`);
  };

  const bar = (k: InstallStep) => {
    if (k === "download" && st.fwDownload) return frac(st.fwDownload);
    if ((k === "erase" || k === "program") && st.fw && st.fw.stage === k) return frac(st.fw);
    return null;
  };

  return (
    <div className="flex flex-col gap-1.5 pt-1" role="status" aria-live="polite">
      <ol className="flex flex-col gap-0.5">
        {steps.map(({ key, state }) => {
          const Icon = STEP_ICON[state];
          const b = state === "now" ? bar(key) : null;
          return (
            <li key={key} className={`flex items-center gap-2 text-[12px] ${state === "todo" ? "text-dim" : state === "now" ? "text-fg" : "text-muted"}`}>
              <Icon size={12} className={`shrink-0 ${state === "done" ? "text-ok" : state === "now" ? "text-primary animate-spin" : ""}`} />
              <span className={b !== null ? "w-56 shrink-0" : ""}>{label(key)}</span>
              {b !== null && (
                <div className="flex-1">
                  <Bar value={b} />
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {st.fwRetry && now === "board" && (
        <p className="text-[11.5px] text-warn">{t("tools.fw.live.retry", { n: st.fwRetry.attempt, detail: st.fwRetry.detail })}</p>
      )}
      {now === "board" && searching && (
        <p className="flex items-start gap-1.5 px-2 py-1.5 rounded-sm bg-warn/10 text-[11.5px] text-warn">
          <Unplug size={13} className="shrink-0 mt-px" />
          <span>{dfu ? t("tools.dfu.replug") : st.fwRetry ? t("tools.fw.live.replugAfterFail") : t("tools.fw.live.replug")}</span>
        </p>
      )}
      <div className="flex items-center gap-2">
        <p className={`flex-1 text-[11px] ${committed ? "text-warn" : "text-dim"}`}>
          {committed && dfu ? t("tools.dfu.dontUnplug") : committed ? t("tools.fw.dontUnplug") : now === "reconnect" ? t("tools.fw.live.reconnectHelp") : t("tools.fw.live.safe")}
        </p>
        {!committed && now !== "reconnect" && (
          <button className="btn btn-ghost h-6 text-[11px]" onClick={() => void tools.fwCancel()}>
            {t("tools.fw.cancel")}
          </button>
        )}
      </div>
    </div>
  );
}

