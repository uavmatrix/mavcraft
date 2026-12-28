// ADS-B transponder (ADS-B out) and the traffic list (ADS-B in): ArduPilot
// ADSB_* parameters, the ICAO address with a generator, the callsign, and the
// transponder's live status. PX4 shows its own ADSB_* parameters.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { ask } from "../../../lib/safety";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, Row, SectionTitle, setParamBit, useParam } from "../../../components/ParamControls";
import {
  ADSB_TYPES,
  EMITTER_TYPES,
  LEN_WIDTHS,
  OFFSET_LATS,
} from "../../../lib/hardware";
import {
  defaultCallsign,
  faultKeys,
  fmtIcao,
  fmtSquawk,
  parseIcao,
  randomIcao,
  reportedState,
  useTransponder,
  validSquawk,
  watchTransponder,
} from "../../../lib/transponder";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { namedOptions, Notice, Stat, StatStrip, useAdded } from "./common";

export function TransponderPage() {
  const px4 = useApp((s) => s.t?.firmware === "px4");
  return px4 ? <Px4TransponderPage /> : <ApTransponderPage />;
}

/** What ArduPilot adds once a type is picked. */
const ADSB_PARAMS = [
  "ADSB_LIST_MAX",
  "ADSB_LIST_RADIUS",
  "ADSB_LIST_ALT",
  "ADSB_ICAO_ID",
  "ADSB_ICAO_SPECL",
  "ADSB_EMIT_TYPE",
  "ADSB_LEN_WIDTH",
  "ADSB_OFFSET_LAT",
  "ADSB_OFFSET_LON",
  "ADSB_RF_CAPABLE",
  "ADSB_RF_SELECT",
  "ADSB_SQUAWK",
  "ADSB_OPTIONS",
  "ADSB_LOG",
];

function ApTransponderPage() {
  const { t } = useTranslation();
  const type = useParam("ADSB_TYPE");
  useAdded(!!type, ADSB_PARAMS);
  const rf = useParam("ADSB_RF_SELECT") ?? 0;
  return (
    <div>
      <SectionTitle>{t("setup.pages.transponder")}</SectionTitle>
      <Lead>{t("transponder.setup.lead")}</Lead>
      <Notice tone="warn">{t("transponder.setup.legal")}</Notice>
      <ParamSelect name="ADSB_TYPE" label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(ADSB_TYPES)} />
      {type === 0 && <Notice>{t("transponder.setup.none")}</Notice>}
      {!!type && (
        <>
          <LiveStatus />

          <SectionTitle>{t("transponder.setup.identity")}</SectionTitle>
          <IcaoRow name="ADSB_ICAO_ID" label={t("transponder.setup.icao")} help={t("transponder.setup.icaoHelp")} generator />
          <CallsignRow />
          <ParamSelect name="ADSB_EMIT_TYPE" label={t("transponder.setup.emitter")} options={EMITTER_TYPES.map(([v]) => ({ v, label: t(`transponder.emitter.${v}`) }))} />
          <ParamSelect name="ADSB_LEN_WIDTH" label={t("transponder.setup.size")} help={t("transponder.setup.sizeHelp")} options={LEN_WIDTHS.map(([v, l]) => ({ v, label: v === 0 ? t("transponder.setup.noData") : l }))} />

          <SectionTitle>{t("transponder.setup.install")}</SectionTitle>
          <ParamSelect name="ADSB_OFFSET_LAT" label={t("transponder.setup.offsetLat")} help={t("transponder.setup.offsetLatHelp")} options={OFFSET_LATS.map(([v, m]) => ({ v, label: offsetLabel(t, v, m) }))} />
          <ParamSelect
            name="ADSB_OFFSET_LON"
            label={t("transponder.setup.offsetLon")}
            options={[
              { v: 0, label: t("transponder.setup.noData") },
              { v: 1, label: t("transponder.setup.bySensor") },
            ]}
          />
          <BitsRow name="ADSB_RF_CAPABLE" label={t("transponder.setup.rfCapable")} help={t("transponder.setup.rfCapableHelp")} bits={["UAT in", "1090ES in", "UAT out", "1090ES out"]} />
          <BitsRow name="ADSB_RF_SELECT" label={t("transponder.setup.rfSelect")} help={t("transponder.setup.rfSelectHelp")} bits={[t("transponder.setup.rx"), t("transponder.setup.tx")]} confirmBit={1} />
          {(rf & 2) !== 0 && <Notice tone="warn">{t("transponder.setup.txOn")}</Notice>}

          <SectionTitle>{t("transponder.setup.squawkTitle")}</SectionTitle>
          <SquawkRow />
          <BitsRow
            name="ADSB_OPTIONS"
            label={t("transponder.setup.options")}
            bits={[t("transponder.setup.opt.0"), t("transponder.setup.opt.1"), t("transponder.setup.opt.2"), t("transponder.setup.opt.3")]}
          />

          <SectionTitle>{t("transponder.setup.traffic")}</SectionTitle>
          <Lead>{t("transponder.setup.trafficLead")}</Lead>
          <ParamNumber name="ADSB_LIST_MAX" label={t("transponder.setup.listMax")} min={1} max={100} />
          <ParamNumber name="ADSB_LIST_RADIUS" label={t("transponder.setup.listRadius")} help={t("transponder.setup.zeroAll")} unit="m" step={1000} min={0} max={100000} />
          <ParamNumber name="ADSB_LIST_ALT" label={t("transponder.setup.listAlt")} help={t("transponder.setup.zeroAll")} unit="m" step={100} min={0} max={32767} />
          <IcaoRow name="ADSB_ICAO_SPECL" label={t("transponder.setup.special")} help={t("transponder.setup.specialHelp")} />
          <ParamSelect name="ADSB_LOG" label={t("transponder.setup.log")} options={[0, 1, 2].map((v) => ({ v, label: t(`transponder.setup.logOpt.${v}`) }))} />
        </>
      )}
    </div>
  );
}

const offsetLabel = (t: TFunction, v: number, m: number) =>
  v === 0 ? t("transponder.setup.noData") : m === 0 ? t("transponder.setup.centre") : t(v < 4 ? "transponder.setup.left" : "transponder.setup.right", { m });

/** What the transponder reports, while this page is open. */
function LiveStatus() {
  const { t } = useTranslation();
  const view = useTransponder((s) => s.view);
  useEffect(() => watchTransponder(), []);
  if (!view || view.kind === "none" || view.kind === "off") return null;
  const known = reportedState(view);
  const status = view.status && !view.status.stale ? view.status : null;
  const health = view.health && !view.health.stale ? view.health : null;
  const faults = status ? faultKeys(status.fault) : [];
  const cmd = view.commanded?.control;
  return (
    <StatStrip>
      <Stat label={t("transponder.setup.driver")}>{t(`transponder.kind.${view.kind}`)}</Stat>
      {view.controllable && (
        <>
          <Stat label={t("transponder.squawk")}>{known ? fmtSquawk(known.squawk) : cmd ? fmtSquawk(cmd.squawk) : "–"}</Stat>
          <Stat label={t("transponder.mode")}>{known?.mode ? t(`transponder.modeName.${known.mode}`) : cmd ? t(`transponder.modeName.${cmd.mode}`) : "–"}</Stat>
        </>
      )}
      {known && (
        <>
          <Stat label="NIC / NACp">
            {known.nic} / {known.nacp}
          </Stat>
          <Stat label={t("transponder.setup.temp")}>{known.temp_c} °C</Stat>
          {known.flight_id && <Stat label={t("transponder.setup.callsign")}>{known.flight_id}</Stat>}
        </>
      )}
      {(view.controllable || status) && (
        <Stat label={t("transponder.setup.faults")} tone={!status ? "warn" : faults.length ? "warn" : "ok"}>
          {!status ? t("transponder.why.noStatus") : faults.length ? faults.map((f) => t(`transponder.why.${f}`)).join(", ") : t("transponder.setup.noFaults")}
        </Stat>
      )}
      {view.kind === "uavionix_mavlink" && (
        <Stat label={t("transponder.setup.health")} tone={!health ? "warn" : health.ok && !health.tx_fail && !health.rx_fail ? "ok" : "bad"}>
          {!health ? t("transponder.why.noHealth") : health.tx_fail ? t("transponder.why.txFail") : health.rx_fail ? t("transponder.why.rxFail") : t("transponder.txOk")}
        </Stat>
      )}
    </StatStrip>
  );
}

/** An ICAO address shown and typed as six hex digits. */
function IcaoRow({ name, label, help, generator }: { name: string; label: string; help?: string; generator?: boolean }) {
  const { t } = useTranslation();
  const value = useParam(name);
  const armed = useVehicle((v) => v.armed, false);
  const shown = value === undefined || value <= 0 ? "" : fmtIcao(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  if (value === undefined) return null;
  const write = (n: number) => void run(core.setParam(name, n), "params.saved", { name, value: n });
  const commit = () => {
    if (text.trim() === "") return value > 0 ? write(0) : undefined;
    const n = parseIcao(text);
    if (n === null) {
      useApp.getState().toast("warn", t("transponder.setup.badIcao"));
      return setText(shown);
    }
    if (n !== value) write(n);
  };
  return (
    <Row label={label} help={help} name={name}>
      <span className="text-xs text-dim">0x</span>
      <input
        className="input h-6 w-[78px] num font-mono uppercase"
        value={text}
        placeholder={generator ? (value === -1 ? t("transponder.setup.preset") : t("transponder.setup.auto")) : t("transponder.setup.off")}
        maxLength={8}
        disabled={armed}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => commit()}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {generator && (
        <button className="btn h-6" disabled={armed} title={t("transponder.setup.generateHelp")} onClick={() => write(randomIcao())}>
          {t("transponder.setup.generate")}
        </button>
      )}
    </Row>
  );
}

/** The callsign: ArduPilot has no parameter for it, so it is sent to the transponder. */
function CallsignRow() {
  const { t } = useTranslation();
  const icao = useParam("ADSB_ICAO_ID") ?? 0;
  const view = useTransponder((s) => s.view);
  const current = view?.status && !view.status.stale ? view.status.flight_id : "";
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const fixed = icao > 0;
  const send = async () => {
    setBusy(true);
    const sent = await run(core.transponderCallsign(text), "transponder.setup.callsignSent", { callsign: text.toUpperCase().trim() });
    setBusy(false);
    if (sent !== undefined) setText("");
  };
  return (
    <Row label={t("transponder.setup.callsign")} help={fixed ? t("transponder.setup.callsignHelp", { def: defaultCallsign(icao) }) : t("transponder.setup.callsignNeedsIcao")}>
      <input
        className="input h-6 w-[96px] font-mono uppercase"
        value={text}
        maxLength={8}
        placeholder={current || (fixed ? defaultCallsign(icao) : "")}
        disabled={!fixed}
        onChange={(e) => setText(e.target.value.replace(/[^a-z0-9 ]/gi, "").toUpperCase())}
        onKeyDown={(e) => e.key === "Enter" && text.trim() && void send()}
      />
      <button className="btn h-6" disabled={!fixed || busy || !text.trim()} onClick={() => void send()}>
        {t("transponder.setup.send")}
      </button>
    </Row>
  );
}

/** ADSB_SQUAWK: the code the transponder starts with, as four octal digits. */
function SquawkRow() {
  const { t } = useTranslation();
  const value = useParam("ADSB_SQUAWK");
  const shown = value === undefined ? "" : fmtSquawk(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const sent = useRef<number | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  if (value === undefined) return null;
  const commit = (code = text) => {
    const n = Number(code);
    if (!/^[0-7]{4}$/.test(code) || !validSquawk(n)) {
      useApp.getState().toast("warn", t("transponder.badSquawk"));
      return setText(shown);
    }
    setText(code);
    // Compare with the last code sent, not the last one the vehicle echoed:
    // 1200 → 7000 → 1200 before the echo must still send the last 1200.
    if (n === (sent.current ?? value)) return;
    sent.current = n;
    // One write at a time, in order, so the last code picked is the one that stays.
    queue.current = queue.current.then(async () => {
      await run(core.setParam("ADSB_SQUAWK", n), "transponder.squawkSet", { code });
      if (sent.current === n) sent.current = null;
    });
  };
  return (
    <Row label={t("transponder.setup.squawk")} help={t("transponder.setup.squawkHelp")} name="ADSB_SQUAWK">
      <input
        className="input h-6 w-[60px] text-center font-mono num"
        value={text}
        maxLength={4}
        onChange={(e) => setText(e.target.value.replace(/[^0-7]/g, ""))}
        onBlur={() => commit()}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {[1200, 7000].map((c) => (
        <button key={c} className="btn h-6 font-mono" onClick={() => commit(fmtSquawk(c))}>
          {fmtSquawk(c)}
        </button>
      ))}
    </Row>
  );
}

/** A bitmask parameter as chips; `confirmBit` asks before it is switched on. */
function BitsRow({ name, label, help, bits, confirmBit }: { name: string; label: string; help?: string; bits: string[]; confirmBit?: number }) {
  const value = useParam(name);
  if (value === undefined) return null;
  const toggle = async (i: number) => {
    const on = (value & (1 << i)) !== 0;
    if (!on && i === confirmBit && !(await ask({ key: "xpdrTx", danger: false }))) return;
    await setParamBit(name, i, !on, null);
  };
  return (
    <Row label={label} help={help} name={name}>
      <div className="flex flex-wrap gap-1 justify-end max-w-[340px]">
        {bits.map((b, i) => (
          <button key={i} className={`btn h-5 px-1.5 text-[10.5px] ${(value & (1 << i)) !== 0 ? "btn-primary" : ""}`} aria-pressed={(value & (1 << i)) !== 0} onClick={() => void toggle(i)}>
            {b}
          </button>
        ))}
      </div>
    </Row>
  );
}

function Px4TransponderPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  return (
    <div>
      <SectionTitle>{t("setup.pages.transponder")}</SectionTitle>
      <Lead>{t("transponder.setup.px4Lead")}</Lead>
      <Notice tone="warn">{t("transponder.setup.legal")}</Notice>
      <MetaParam name="ADSB_ICAO_ID" label={t("transponder.setup.icao")} />
      <MetaParam name="ADSB_CALLSIGN_1" label={t("transponder.setup.callsign1")} />
      <MetaParam name="ADSB_CALLSIGN_2" label={t("transponder.setup.callsign2")} />
      <MetaParam name="ADSB_EMIT_TYPE" label={t("transponder.setup.emitter")} />
      <MetaParam name="ADSB_LEN_WIDTH" label={t("transponder.setup.size")} />
      <MetaParam name="ADSB_GPS_OFF_LAT" label={t("transponder.setup.offsetLat")} />
      <MetaParam name="ADSB_GPS_OFF_LON" label={t("transponder.setup.offsetLon")} />
      <MetaParam name="ADSB_SQUAWK" label={t("transponder.setup.squawk")} />
      <MetaParam name="ADSB_EMERGC" label={t("transponder.setup.emergency")} />
      <MetaParam name="ADSB_LIST_MAX" label={t("transponder.setup.listMax")} />
      <MetaParam name="ADSB_ICAO_SPECL" label={t("transponder.setup.special")} />
    </div>
  );
}
