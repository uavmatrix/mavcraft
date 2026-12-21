// DFU mode on the firmware page: for boards that have no ArduPilot/PX4
// bootloader (new, bricked, or running Betaflight/INAV). The board is
// plugged in with BOOT held; the chip's ROM bootloader takes the ArduPilot
// bootloader plus firmware, or the bootloader alone.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Copy, Cpu, Globe, FileUp, Search, ShieldCheck, Usb, Wrench } from "lucide-react";
import { errorText, run } from "../../lib/actions";
import { core, isCoreError, type MspBoard } from "../../lib/core";
import { useVehicle } from "../../lib/store";
import { beginOnVehicle } from "../../lib/setupVehicle";
import { dfu, dfuRows, osKind, UDEV_COMMAND, windowsDriverOk, ZADIG_URL, type DfuBoard, type DfuSeen, type DfuSource } from "../../lib/dfu";
import { openExternal } from "../../lib/help";
import { fmtBytes, frac, tools, useTools, type Channel, type FirmwareChoice } from "../../lib/tools";
import { Step } from "../setup/common";
import { Bar } from "./common";
import { InstallProgress } from "./FirmwarePage";

type Want = "ardupilot" | "bootloader" | "inav";
const VEHICLES = ["Copter", "Plane", "Rover", "Sub", "Heli"];

/**
 * `onBootloader(autopilot)`: the ArduPilot bootloader is on the board and
 * waits for firmware; the page goes back to the normal install for it.
 */
export function DfuPanel({ onBack, onBootloader }: { onBack: () => void; onBootloader: (autopilot: "ardupilot" | "px4") => void }) {
  const { t } = useTranslation();
  const st = useTools();
  const os = osKind();
  const [board, setBoard] = useState<DfuBoard | null>(null);
  const [seen, setSeen] = useState<DfuSeen | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [want, setWant] = useState<Want>("ardupilot");
  const [then, setThen] = useState<"ardupilot" | "px4">("px4");
  const [channel, setChannel] = useState<Channel>("stable");
  const [vehicle, setVehicle] = useState("Copter");
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<FirmwareChoice[] | null>(null);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [pick, setPick] = useState<DfuSource | null>(null);
  const [flashing, setFlashing] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [showDriver, setShowDriver] = useState(false);
  // INAV releases, loaded the first time INAV is picked.
  const [inav, setInav] = useState<FirmwareChoice[] | null>(null);
  const [inavError, setInavError] = useState<string | null>(null);
  // A connected INAV or Betaflight board, which can restart into DFU itself.
  const fw = useVehicle((v) => v.firmware, null);
  const sysid = useVehicle((v) => v.sysid, 0);
  const [msp, setMsp] = useState<MspBoard | null>(null);
  // Only the newest read counts: another board picked meanwhile wins.
  const boardRead = useRef(0);
  const [restarting, setRestarting] = useState(false);

  const resetLive = () => useTools.getState().set({ fw: null, fwDownload: null, fwSearching: false, fwPhase: null, fwRetry: null });

  // Watch USB for a DFU device (cheap: no open), so a missing Windows
  // driver shows up before anything is pressed.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const s = await dfu.present().catch(() => null);
      if (!stop) setSeen(s);
    };
    void tick();
    const id = setInterval(tick, 1500);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);

  const loadList = async () => {
    setListing(true);
    setListError(null);
    try {
      setChoices(await dfu.list());
    } catch (e) {
      setListError(errorText(e));
    } finally {
      setListing(false);
      useTools.getState().set({ fwDownload: null });
    }
  };
  useEffect(() => {
    void loadList();
  }, []);

  const loadInav = async () => {
    setInavError(null);
    try {
      setInav(await dfu.listInav());
    } catch (e) {
      setInavError(errorText(e));
    }
  };
  useEffect(() => {
    if (want === "inav" && inav === null && !inavError) void loadInav();
  }, [want, inav, inavError]);

  // What the connected INAV/Betaflight board runs: INAV's file for its
  // target is offered first.
  useEffect(() => {
    const token = ++boardRead.current;
    setMsp(null);
    if (fw !== "inav" && fw !== "betaflight") return;
    void core
      .mspBoardInfo()
      .then((b) => {
        if (token !== boardRead.current) return;
        setMsp(b);
        if (b.firmware === "inav") {
          setWant("inav");
          setChannel("stable");
          setQuery(b.target);
          setPick(null);
        }
      })
      .catch(() => {});
    return () => {
      boardRead.current++;
    };
  }, [fw, sysid]);

  const list = want === "inav" ? inav : choices;
  const rows = useMemo(
    () =>
      list
        ? dfuRows(list, { channel, vehicle: want === "ardupilot" ? vehicle : want === "inav" ? "INAV" : null, query, family: board?.family ?? null }).slice(0, 300)
        : [],
    [list, channel, vehicle, query, want, board],
  );

  // Another list on show: a build picked from the old one isn't in sight any
  // more, so it goes. A local file stays.
  const show = (next: { channel?: Channel; vehicle?: string }) => {
    if ((next.channel ?? channel) === channel && (next.vehicle ?? vehicle) === vehicle) return;
    if (next.channel) setChannel(next.channel);
    if (next.vehicle) setVehicle(next.vehicle);
    setPick((p) => (p && "url" in p ? null : p));
  };

  const select = (c: FirmwareChoice) =>
    setPick(
      want === "inav"
        ? { url: c.url, label: `INAV ${c.version} ${c.platform}` }
        : want === "ardupilot"
          ? { url: c.url, label: `${c.platform} ${t(`tools.fw.vehicle.${c.vehicle}`, { defaultValue: c.vehicle })} ${c.version}` }
          : { bootloader: c.platform, label: t("tools.dfu.blLabel", { name: c.platform }) },
    );

  // Restart the connected board into DFU mode over MSP, then look for it.
  const restartDfu = async () => {
    if (!(await beginOnVehicle("dfu", false))) return;
    setResult(null);
    setRestarting(true);
    try {
      await core.mspRebootDfu();
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
      setRestarting(false);
      return;
    }
    setRestarting(false);
    setMsp(null);
    await find();
  };

  const driverBad = os === "windows" && seen ? windowsDriverOk(seen.driver) === false : false;

  const find = async () => {
    setResult(null);
    setAccessError(null);
    resetLive();
    try {
      setBoard(await dfu.find(30));
    } catch (e) {
      if (isCoreError(e) && e.code === "fw_dfu_access") {
        setAccessError(errorText(e));
        setShowDriver(true);
      } else setResult({ ok: false, text: errorText(e) });
    } finally {
      resetLive();
    }
  };

  const install = async () => {
    if (!pick) return;
    setResult(null);
    setAccessError(null);
    resetLive();
    setFlashing(true);
    try {
      await dfu.flash(pick, board?.id ?? null, 30);
      setBoard(null);
      if ("bootloader" in pick) {
        setResult({ ok: true, text: t("tools.dfu.doneBootloader") });
        onBootloader(then);
      } else setResult({ ok: true, text: t("tools.dfu.done", { what: pick.label }) });
    } catch (e) {
      // The board may come back as a new USB device after a replug: the
      // next try looks again (and refuses if two boards are in DFU mode).
      setBoard(null);
      if (isCoreError(e) && e.code === "fw_dfu_access") {
        setAccessError(errorText(e));
        setShowDriver(true);
      } else setResult({ ok: false, text: errorText(e) });
    } finally {
      setFlashing(false);
      resetLive();
    }
  };

  const searching = st.fwSearching && !flashing;
  const left = st.fwPhase?.left_s ?? null;

  return (
    <div className="max-w-[760px]">
      <div className="flex items-center gap-2 px-3 pt-2">
        <button
          className="btn btn-ghost h-6 text-[11px]"
          disabled={flashing}
          onClick={async () => {
            // A search left running would keep the normal page's Find disabled.
            if (useTools.getState().fwSearching) {
              await tools.fwCancel().catch(() => {});
              resetLive();
            }
            onBack();
          }}
        >
          <ArrowLeft size={12} />
          {t("tools.dfu.back")}
        </button>
        <p className="text-[11px] text-dim">{t("tools.dfu.intro")}</p>
      </div>
      <ol className="px-3 py-2">
        <Step n={1} state={board ? "done" : "now"}>
          {t("tools.dfu.step1")}
        </Step>
        <Step n={2} state={pick ? "done" : board ? "now" : "todo"}>
          {t("tools.dfu.step2")}
        </Step>
        <Step n={3} state={pick ? "now" : "todo"}>
          {t("tools.dfu.step3")}
        </Step>
      </ol>

      {msp && (
        <section className="mx-3 mb-3 border border-line rounded-lg px-3 py-2 flex items-center gap-3">
          <Usb size={14} className="text-primary shrink-0" />
          <p className="flex-1 text-[12px]">
            {t("tools.dfu.mspBoard", { fw: msp.firmware === "inav" ? "INAV" : "Betaflight", version: msp.version, target: msp.target })}
            <span className="block text-[11px] text-dim">{t("tools.dfu.mspRestartHelp")}</span>
            {msp.firmware === "betaflight" && <span className="block text-[11px] text-dim">{t("tools.dfu.mspBf")}</span>}
          </p>
          <button className="btn h-7 px-3" disabled={restarting || flashing || st.fwSearching} onClick={() => void restartDfu()}>
            {restarting ? t("tools.dfu.mspRestarting") : t("tools.dfu.mspRestart")}
          </button>
        </section>
      )}

      {/* 1. DFU mode */}
      <section className="mx-3 mb-3 border border-line rounded-lg">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-line">
          <Cpu size={14} className="text-primary" />
          <h3 className="text-[12px] font-semibold me-auto">{t("tools.dfu.board")}</h3>
          {searching && (
            <button className="btn btn-ghost h-6 text-[11px]" onClick={() => void tools.fwCancel()}>
              {t("tools.fw.cancel")}
            </button>
          )}
          <button className="btn" disabled={st.fwSearching || flashing} onClick={find}>
            <Usb size={14} />
            {searching ? t("tools.fw.searching") : t("tools.dfu.find")}
          </button>
        </div>
        <div className="px-3 py-2 text-[11.5px] flex flex-col gap-2">
          {board ? (
            <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
              <span className="text-dim">{t("tools.dfu.device")}</span>
              <span className="num">
                {board.product ?? "DFU"} · {hex4(board.vendor_id)}:{hex4(board.product_id)}
              </span>
              <span className="text-dim">{t("tools.dfu.chip")}</span>
              <span className="num">{board.family ? t("tools.dfu.family", { family: board.family }) : t("tools.dfu.unknownChip")}</span>
              <span className="text-dim">{t("tools.fw.flash")}</span>
              <span className="num">
                {fmtBytes(board.flash_size)} <span className="text-dim">({board.sectors})</span>
              </span>
            </div>
          ) : (
            <ol className="list-decimal ps-4 text-[11.5px] text-muted space-y-0.5">
              <li>{t("tools.dfu.how1")}</li>
              <li>{t("tools.dfu.how2")}</li>
              <li>{t("tools.dfu.how3")}</li>
            </ol>
          )}
          {searching && (
            <p className="text-warn text-[11px]">{left !== null ? t("tools.dfu.waiting", { s: left }) : t("tools.fw.live.waitingNoTime")}</p>
          )}
          {seen && !board && !searching && !driverBad && <p className="text-ok text-[11px]">{t("tools.dfu.seen")}</p>}
          {(accessError || driverBad) && (
            <p className="px-2 py-1.5 rounded-sm bg-bad/10 text-bad text-[11.5px]">
              {os === "windows" ? t("tools.dfu.accessWindows", { driver: seen?.driver ?? "–" }) : os === "linux" ? t("tools.dfu.accessLinux") : t("tools.dfu.accessMac")}
              {accessError && <span className="block text-[10.5px] opacity-80 mt-0.5">{accessError}</span>}
            </p>
          )}
          {os !== "mac" && (
            <div className="border-t border-line pt-1.5">
              <button className="flex items-center gap-1.5 text-[11px] text-muted hover:text-fg" onClick={() => setShowDriver((v) => !v)}>
                <Wrench size={12} />
                {os === "windows" ? t("tools.dfu.driverWindowsTitle") : t("tools.dfu.driverLinuxTitle")}
              </button>
              {showDriver && (os === "windows" ? <WindowsDriver /> : <LinuxDriver />)}
            </div>
          )}
        </div>
      </section>

      {/* 2. What to write */}
      <section className="mx-3 mb-3 border border-line rounded-lg">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line">
          <div className="seg">
            {(["ardupilot", "bootloader", "inav"] as Want[]).map((w) => (
              <button key={w} data-on={want === w} onClick={() => (setWant(w), setPick(null), w === "inav" && channel === "dev" && setChannel("stable"))}>
                {t(`tools.dfu.want.${w}`)}
              </button>
            ))}
          </div>
          {want === "inav" ? (
            <div className="seg">
              {(["stable", "beta"] as Channel[]).map((c) => (
                <button key={c} data-on={channel === c} onClick={() => show({ channel: c })}>
                  {t(`tools.fw.channel.${c}`)}
                </button>
              ))}
            </div>
          ) : want === "ardupilot" ? (
            <>
              <div className="seg">
                {(["stable", "beta", "dev"] as Channel[]).map((c) => (
                  <button key={c} data-on={channel === c} onClick={() => show({ channel: c })}>
                    {t(`tools.fw.channel.${c}`)}
                  </button>
                ))}
              </div>
              <div className="seg">
                {VEHICLES.map((v) => (
                  <button key={v} data-on={vehicle === v} onClick={() => show({ vehicle: v })}>
                    {t(`tools.fw.vehicle.${v}`)}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="seg" title={t("tools.dfu.thenHelp")}>
              {(["px4", "ardupilot"] as const).map((a) => (
                <button key={a} data-on={then === a} onClick={() => setThen(a)}>
                  {t("tools.dfu.then", { what: t(`firmware.${a}`) })}
                </button>
              ))}
            </div>
          )}
          <span className="flex-1" />
          <div className="relative">
            <Search size={12} className="absolute start-2 top-2 text-dim" />
            <input className="input ps-6 w-36" placeholder={t("tools.dfu.filter")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <button
            className="btn"
            onClick={async () => {
              const r = await run(dfu.pickFile());
              if (r) setPick({ file: r[0], label: r[0].split(/[\\/]/).pop() ?? r[0], info: r[1] });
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
        <div className="max-h-[240px] overflow-y-auto">
          {want === "inav" && inavError ? (
            <p className="px-3 py-3 text-[12px] text-bad">
              {inavError}{" "}
              <button className="underline" onClick={() => void loadInav()}>
                {t("tools.fw.tryAgain")}
              </button>
            </p>
          ) : (want === "inav" ? inav === null : listing) ? (
            <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.loading")}</p>
          ) : want !== "inav" && listError ? (
            <p className="px-3 py-3 text-[12px] text-bad">
              {listError}{" "}
              <button className="underline" onClick={() => loadList()}>
                {t("tools.fw.tryAgain")}
              </button>
            </p>
          ) : rows.length === 0 ? (
            <p className="px-3 py-3 text-[12px] text-dim">{t("tools.fw.noneFor")}</p>
          ) : (
            <table className="w-full text-[12px]">
              <tbody>
                {rows.map(({ c, chipMatch }) => {
                  const key = want === "bootloader" ? c.platform : c.url;
                  const on = pick !== null && ("url" in pick ? pick.url === key : "bootloader" in pick && pick.bootloader === key);
                  return (
                    <tr
                      key={key}
                      onClick={() => select(c)}
                      className={`border-b border-line/50 cursor-default ${on ? "bg-primary-soft" : "hover:bg-raised/50"}`}
                    >
                      <td className="px-3 py-1 w-5">
                        <input
                          type="radio"
                          name="dfu-target"
                          className="accent-(--primary) w-3 h-3 align-middle"
                          checked={on}
                          onChange={() => select(c)}
                          aria-label={want === "bootloader" ? t("tools.dfu.blLabel", { name: c.platform }) : `${c.platform} ${c.vehicle} ${c.version}`}
                        />
                      </td>
                      <td className="py-1 num">{c.platform}</td>
                      <td className="py-1 text-muted">{want === "bootloader" ? t("tools.dfu.blOnly") : c.version}</td>
                      <td className="py-1 pe-3 text-end">{chipMatch && <span className="text-[10px] text-ok font-semibold">{t("tools.dfu.chipMatch", { family: board?.family })}</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="px-3 py-1.5 border-t border-line text-[11px] text-dim">{want === "inav" ? t(msp?.firmware === "inav" ? "tools.dfu.inavHelpBoard" : "tools.dfu.inavHelp") : want === "ardupilot" ? t("tools.dfu.pickHelp") : t("tools.dfu.blHelp")}</p>
      </section>

      {/* 3. Install */}
      <section className="mx-3 border border-line rounded-lg px-3 py-2.5 flex flex-col gap-2">
        <div className="flex items-center gap-3">
          <div className="flex-1 min-w-0 text-[12px]">
            {pick ? (
              <>
                <span className="text-dim">{t("tools.fw.selected")}</span> <span className="num">{pick.label}</span>
                {"info" in pick && (
                  <span className="text-dim">
                    {" "}
                    · {pick.info.format.toUpperCase()} · {fmtBytes(pick.info.size)} · 0x{pick.info.start.toString(16).padStart(8, "0")}
                  </span>
                )}
              </>
            ) : (
              <span className="text-dim">{t("tools.fw.pickFirst")}</span>
            )}
          </div>
          <button className="btn btn-primary" disabled={!pick || flashing || st.fwSearching} onClick={install}>
            {flashing ? t("tools.fw.installing") : t("tools.dfu.install")}
          </button>
        </div>
        {pick && !flashing && !result && (
          <p className="flex items-start gap-1.5 text-[11px] text-dim">
            <ShieldCheck size={12} className="shrink-0 mt-px text-ok" />
            <span>{t("tools.dfu.safe")}</span>
          </p>
        )}
        {flashing && <InstallProgress fromUrl={!(pick && "file" in pick)} reconnect={false} dfu />}
        {result && <p className={`text-[12px] ${result.ok ? "text-ok" : "text-bad"}`}>{result.text}</p>}
        {result && !result.ok && <p className="text-[11px] text-dim">{t("tools.dfu.failHelp")}</p>}
      </section>
    </div>
  );
}

const hex4 = (n: number) => n.toString(16).padStart(4, "0");

function WindowsDriver() {
  const { t } = useTranslation();
  return (
    <div className="mt-1.5 text-[11.5px] text-muted flex flex-col gap-1">
      <ol className="list-decimal ps-4 space-y-0.5">
        <li>{t("tools.dfu.win1")}</li>
        <li>
          {t("tools.dfu.win2")}{" "}
          <button className="inline-flex items-center gap-0.5 text-primary underline" onClick={() => void openExternal(ZADIG_URL)}>
            zadig.akeo.ie
            <Globe size={10} />
          </button>
        </li>
        <li>{t("tools.dfu.win3")}</li>
        <li>{t("tools.dfu.win4")}</li>
      </ol>
      <p className="text-[10.5px] text-dim">{t("tools.dfu.winNote")}</p>
    </div>
  );
}

function LinuxDriver() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-1.5 text-[11.5px] text-muted flex flex-col gap-1">
      <p>{t("tools.dfu.linux1")}</p>
      <div className="flex items-start gap-1.5">
        <code className="flex-1 block px-2 py-1 rounded-sm bg-raised text-[10.5px] num break-all select-text">{UDEV_COMMAND}</code>
        <button
          className="btn btn-ghost h-6 px-1.5 text-[11px]"
          onClick={() =>
            void navigator.clipboard
              .writeText(UDEV_COMMAND)
              .then(() => setCopied(true))
              .catch(() => {})
          }
        >
          <Copy size={12} />
          {copied ? t("tools.dfu.copied") : t("tools.dfu.copy")}
        </button>
      </div>
      <p className="text-[10.5px] text-dim">{t("tools.dfu.linux2")}</p>
    </div>
  );
}
