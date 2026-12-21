// ADS-B transponder in the top bar: squawk and mode at a glance, and a
// popover with an octal keypad, the mode, IDENT and emergency. Shown only
// while the vehicle (ArduPilot) has a transponder driver set up.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { guard, useConfirm } from "../lib/safety";
import { useApp } from "../lib/store";
import { openSetup } from "../views/SetupView";
import {
  chipState,
  EMERGENCIES,
  EMERGENCY_SQUAWKS,
  fmtSquawk,
  nextControl,
  refreshTransponder,
  reportedState,
  squawkFor,
  typeDigit,
  useTransponder,
  validSquawk,
  VFR_CODES,
  watchTransponder,
  type Emergency,
  type XpdrControl,
  type XpdrMode,
} from "../lib/transponder";
import { arrow, isolate } from "../lib/bidi";
import { shortcutKey } from "../lib/windowKeys";

const MODES: XpdrMode[] = ["standby", "on", "alt"];

export function TransponderChip() {
  const { t } = useTranslation();
  const view = useTransponder((s) => s.view);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => watchTransponder(), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);
  const chip = chipState(view, params, fw);
  if (!chip.show) return null;
  const sq = chip.squawk === null ? "----" : fmtSquawk(chip.squawk);
  const modeText = chip.mode ? t(`transponder.modeShort.${chip.mode}`) : "–";
  const sqColour = chip.tone === "bad" ? "text-bad" : "text-primary";
  const modeColour = chip.mode === "standby" || !chip.mode ? "text-dim" : chip.tone === "ok" ? "text-ok" : chip.tone === "bad" ? "text-bad" : "text-warn";
  const ring = chip.tone === "bad" ? "ring-1 ring-bad/70 bg-bad/10" : chip.tone === "warn" ? "ring-1 ring-warn/50" : open ? "ring-1 ring-primary/70" : "";
  const title = [t("transponder.chipTitle"), chip.why ? t(`transponder.why.${chip.why}`) : null].filter(Boolean).join("\n");
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        title={title}
        aria-label={t("transponder.chipAria", { squawk: sq, mode: modeText })}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap num hover:bg-line focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary ${ring}`}
      >
        <span className="text-dim text-[10.5px] tracking-wide">{t("transponder.chip")}</span>
        <b className={`font-mono font-semibold ${sqColour}`}>{sq}</b>
        <span className={`font-mono text-[10.5px] font-semibold ${modeColour}`}>{modeText}</span>
        {chip.tone === "warn" && <i className="w-1.5 h-1.5 rounded-full bg-warn" />}
      </button>
      {open && <Popover close={() => setOpen(false)} />}
    </div>
  );
}

function Popover({ close }: { close: () => void }) {
  const { t } = useTranslation();
  const view = useTransponder((s) => s.view);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const armed = useApp((s) => s.t?.armed ?? false);
  const chip = chipState(view, params, fw);
  const live = !!view?.controllable;
  const [entry, setEntry] = useState("");
  const [busy, setBusy] = useState(false);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  // The squawk before an emergency, to go back to when it is over.
  const before = useRef<number | null>(null);
  const cmd = view?.commanded?.control ?? null;
  const inEmergency = (cmd?.emergency ?? "none") !== "none" || (chip.squawk !== null && chip.squawk in EMERGENCY_SQUAWKS);

  const send = async (change: Partial<XpdrControl>, okKey?: string, vars?: Record<string, unknown>) => {
    const c = nextControl(view, change, params);
    if (!c) return void useApp.getState().toast("warn", t("transponder.pickModeFirst"));
    setBusy(true);
    await run(core.transponderControl(c), okKey, vars);
    setBusy(false);
    refreshTransponder();
  };

  /** Squawk: live control, or the ADSB_SQUAWK parameter for drivers without it. */
  const setSquawk = async (code: number) => {
    if (!validSquawk(code)) return void useApp.getState().toast("warn", t("transponder.badSquawk"));
    const em = EMERGENCY_SQUAWKS[code];
    const apply = async () => {
      if (em && chip.squawk !== null && !(chip.squawk in EMERGENCY_SQUAWKS)) before.current = chip.squawk;
      if (live) await send({ squawk: code, ...(em ? {} : { emergency: "none" }) }, "transponder.squawkSet", { code: fmtSquawk(code) });
      else await run(core.setParam("ADSB_SQUAWK", code), "transponder.squawkSet", { code: fmtSquawk(code) });
      setEntry("");
    };
    if (em) await guard({ kind: "transponder", what: "emergency", code: fmtSquawk(code) }, apply);
    else await apply();
  };

  const setMode = async (m: XpdrMode) => {
    const apply = async () => {
      if (live) await send({ mode: m });
      else {
        const rf = params.ADSB_RF_SELECT?.value ?? 1;
        // Bit 1 transmits; receive (bit 0) stays as it is.
        await run(core.setParam("ADSB_RF_SELECT", m === "standby" ? rf & ~2 : rf | 2));
      }
    };
    if (m === "standby") await guard({ kind: "transponder", what: "standby" }, apply);
    else await apply();
  };

  const declare = async (e: Emergency) => {
    const code = squawkFor(e);
    setEmergencyOpen(false);
    const shown = code === null ? t(`transponder.emergency.${e}`) : fmtSquawk(code);
    await guard({ kind: "transponder", what: "emergency", code: shown }, async () => {
      if (code !== null && chip.squawk !== null && !(chip.squawk in EMERGENCY_SQUAWKS)) before.current = chip.squawk;
      await send({ ...(code === null ? {} : { squawk: code }), emergency: e }, "transponder.emergencySet", { code: shown });
    });
  };

  const endEmergency = async () => {
    // An emergency without its own squawk keeps the squawk it had.
    const keep = chip.squawk !== null && !(chip.squawk in EMERGENCY_SQUAWKS) ? chip.squawk : null;
    const back = keep ?? before.current ?? (params.ADSB_SQUAWK?.value !== undefined && !(params.ADSB_SQUAWK.value in EMERGENCY_SQUAWKS) ? params.ADSB_SQUAWK.value : VFR_CODES[1]);
    if (live) await send({ squawk: back, emergency: "none" }, "transponder.emergencyEnded", { code: fmtSquawk(back) });
    else await run(core.setParam("ADSB_SQUAWK", back), "transponder.emergencyEnded", { code: fmtSquawk(back) });
    before.current = null;
  };

  // Typing digits, Enter to set, Backspace and Esc. Runs before the app's
  // shortcuts (capture) and claims the keys, so digits don't switch views.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA")) return;
      if (useConfirm.getState().pending || e.metaKey || e.ctrlKey || e.altKey) return;
      const digit = shortcutKey(e);
      if (/^[0-7]$/.test(digit)) {
        setEntry((s) => typeDigit(s, digit));
        e.preventDefault();
      } else if (e.key === "Backspace") {
        setEntry((s) => s.slice(0, -1));
        e.preventDefault();
      } else if (e.key === "Escape") {
        e.preventDefault();
        if (entry) setEntry("");
        else close();
      } else if (e.key === "Enter" && entry.length === 4) {
        void setSquawk(Number(entry));
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const shown = entry ? entry.padEnd(4, "·") : chip.squawk === null ? "----" : fmtSquawk(chip.squawk);
  const known = reportedState(view);
  const health = view?.health && !view.health.stale ? view.health : null;
  const statusLine = (() => {
    if (chip.why) return { tone: chip.tone === "bad" ? "text-bad" : chip.tone === "off" ? "text-dim" : "text-warn", text: t(`transponder.why.${chip.why}`) };
    const parts = [t(health || known ? "transponder.txOk" : "transponder.configured")];
    if (known && (known.nic || known.nacp)) parts.push(t("transponder.nicNacp", { nic: known.nic, nacp: known.nacp }));
    return { tone: "text-ok", text: parts.join(" · ") };
  })();
  const status = view?.status && !view.status.stale ? view.status : null;

  return (
    <div className="absolute end-0 top-full mt-1.5 w-[280px] panel p-3 shadow-[0_12px_32px_rgba(0,0,0,.5)] z-50" role="dialog" aria-label={t("transponder.title")}>
      <div className="flex items-center justify-between mb-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("transponder.squawk")}</span>
        <span className={`text-[11px] ${statusLine.tone}`}>● {statusLine.text}</span>
      </div>
      <div className="flex gap-2.5 mb-2.5">
        <div className="flex gap-[3px] font-mono" aria-live="polite">
          {shown.split("").map((d, i) => (
            <span
              key={i}
              className={`w-[34px] h-11 rounded-md bg-black/60 border flex items-center justify-center text-[26px] font-semibold ${
                inEmergency && !entry ? "text-bad border-bad/60" : "text-primary"
              } ${entry && i === Math.min(entry.length, 3) ? "border-primary" : "border-line"}`}
            >
              {d}
            </span>
          ))}
        </div>
        {live ? (
          <button
            className={`flex-1 h-11 rounded-md font-bold text-[12.5px] tracking-wide disabled:opacity-50 ${view?.ident_active ? "bg-primary/20 text-primary border border-primary animate-pulse" : "btn-primary bg-primary text-primary-fg hover:brightness-110"}`}
            disabled={busy || !chip.mode || chip.mode === "standby"}
            title={t("transponder.identHelp")}
            onClick={() => void send({ ident: true }, "transponder.identSent")}
          >
            {view?.ident_active ? t("transponder.identActive") : t("transponder.ident")}
          </button>
        ) : (
          <span className="flex-1 text-[10.5px] leading-snug text-dim self-center">{t("transponder.noLiveControl")}</span>
        )}
      </div>
      {entry.length === 4 ? (
        <div className="flex gap-1.5 mb-2.5">
          <button className="btn btn-primary flex-1 h-7" disabled={busy} onClick={() => void setSquawk(Number(entry))}>
            {t("transponder.setSquawk", { code: entry })}
          </button>
          <button className="btn h-7" onClick={() => setEntry("")}>
            {t("transponder.cancel")}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-4 gap-1 mb-2.5 font-mono">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((d) => (
            <button key={d} className="h-[26px] rounded-[5px] bg-raised border border-line text-[12.5px] hover:brightness-125" onClick={() => setEntry((s) => typeDigit(s, String(d)))}>
              {d}
            </button>
          ))}
          {VFR_CODES.map((c) => (
            <button key={c} className="col-span-2 h-[26px] rounded-[5px] bg-raised border border-line text-[11px] font-sans hover:brightness-125" disabled={busy} onClick={() => void setSquawk(c)}>
              {t("transponder.vfr", { code: fmtSquawk(c) })}
            </button>
          ))}
        </div>
      )}
      <div className="seg w-full mb-2.5" role="radiogroup" aria-label={t("transponder.mode")}>
        {(live ? MODES : (["standby", "alt"] as XpdrMode[])).map((m) => (
          <button key={m} className="flex-1" data-on={chip.mode === m} disabled={busy} role="radio" aria-checked={chip.mode === m} onClick={() => chip.mode !== m && void setMode(m)} title={t(`transponder.modeHelp.${live ? m : m === "alt" ? "tx" : "standby"}`)}>
            {live ? t(`transponder.modeName.${m}`) : t(m === "alt" ? "transponder.modeName.tx" : "transponder.modeName.standby")}
          </button>
        ))}
      </div>
      {emergencyOpen && (
        <div className="mb-2.5 rounded-md border border-bad/40 bg-bad/5 p-1 grid gap-0.5">
          {EMERGENCIES.map((e) => (
            <button key={e} className="h-[26px] rounded-[5px] text-[11.5px] text-start px-2 flex items-center gap-2 hover:bg-bad/15" onClick={() => void declare(e)}>
              <b className="font-mono text-bad w-9 shrink-0">{squawkFor(e) !== null ? fmtSquawk(squawkFor(e)!) : ""}</b>
              <span className="truncate">{t(`transponder.emergency.${e}`)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <button
          className="text-[11px] text-muted hover:text-fg truncate"
          title={t("transponder.openSetup")}
          onClick={() => {
            close();
            openSetup("transponder");
          }}
        >
          {t(`transponder.kind.${view?.kind ?? "unknown"}`)}
          {status && view?.kind === "uavionix_ucp" ? ` · ${isolate(`${status.temp_c}°C`)}` : ""} {arrow()}
        </button>
        {inEmergency ? (
          <button className="btn h-6 text-[11px] text-bad border-bad/50 whitespace-nowrap shrink-0" disabled={busy} onClick={() => void endEmergency()}>
            {t("transponder.endEmergency")}
          </button>
        ) : live ? (
          <button className="btn h-6 text-[11px] text-bad border-bad/50 whitespace-nowrap shrink-0" disabled={busy} aria-expanded={emergencyOpen} onClick={() => setEmergencyOpen(!emergencyOpen)}>
            {t("transponder.emergencyMenu")}
          </button>
        ) : null}
      </div>
      {armed && chip.mode === "standby" && <p className="mt-2 text-[10.5px] text-warn leading-snug">{t("transponder.standbyArmed")}</p>}
    </div>
  );
}
