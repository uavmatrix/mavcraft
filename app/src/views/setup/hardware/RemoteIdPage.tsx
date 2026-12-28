// Remote ID (Open Drone ID): the vehicle's DID_* parameters (PX4: COM_ARM_ODID),
// the live checklist, and the operator's setup that the ground station sends
// to every vehicle with Remote ID: aircraft id (per vehicle), operator id,
// description, and where the operator location comes from.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ask, guard } from "../../../lib/safety";
import { useApp } from "../../../lib/store";
import { ParamNumber, ParamSelect, Row, SectionTitle, setParamBit, useParam } from "../../../components/ParamControls";
import { YourPositionSection } from "../../../components/YourPositionSection";
import { CheckRow } from "../../../components/RemoteIdChip";
import { useFollow } from "../../../lib/follow";
import {
  checks,
  cleanSelfId,
  effectiveLocation,
  EU_CATEGORIES,
  EU_CLASSES,
  ID_TYPES,
  operatorIdBroadcast,
  operatorIdProblem,
  refreshRemoteId,
  UA_TYPES,
  uasIdProblem,
  useRemoteId,
  useRidPrefs,
  typedPoint,
  watchRemoteId,
  withBasicId,
  type LocationSource,
  type Region,
} from "../../../lib/remoteId";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { Notice, useAdded } from "./common";

const REGIONS: Region[] = ["faa", "eu", "other"];
const SOURCES: LocationSource[] = ["live", "takeoff", "fixed"];

export function RemoteIdPage() {
  const { t } = useTranslation();
  const px4 = useApp((s) => s.t?.firmware === "px4");
  useEffect(() => watchRemoteId(), []);
  return (
    <div>
      <SectionTitle>{t("setup.pages.remoteid")}</SectionTitle>
      <Lead>{t("remoteId.setup.lead")}</Lead>
      <Notice tone="warn">{t("remoteId.setup.legal")}</Notice>
      <Status />
      {px4 ? <Px4Params /> : <ApParams />}
      <AircraftId />
      <Operator />
      <OperatorLocation />
    </div>
  );
}

/** The checklist, as the top bar chip shows it. */
function Status() {
  const { t } = useTranslation();
  const view = useRemoteId((s) => s.view);
  if (!view || !view.fitted) return <Notice>{t("remoteId.setup.notFitted")}</Notice>;
  return (
    <div className="mx-3 mb-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
      <ul className="flex flex-col gap-1">
        {checks(view).map((c) => (
          <CheckRow key={c.id} c={c} />
        ))}
      </ul>
      {view.vehicle_says && <p className="mt-1.5 text-[11px] text-muted font-mono break-words">{view.vehicle_says}</p>}
    </div>
  );
}

/** What ArduPilot adds once Remote ID is on. */
const DID_PARAMS = ["DID_MAVPORT", "DID_CANDRIVER", "DID_OPTIONS", "DID_BARO_ACC"];

function ApParams() {
  const { t } = useTranslation();
  const enable = useParam("DID_ENABLE");
  useAdded(!!enable, DID_PARAMS);
  const options = useParam("DID_OPTIONS");
  const port = useParam("DID_MAVPORT");
  const can = useParam("DID_CANDRIVER");
  return (
    <>
      <SectionTitle>{t("remoteId.setup.vehicle")}</SectionTitle>
      <ParamSelect
        name="DID_ENABLE"
        label={t("remoteId.setup.enable")}
        help={t("setup.rebootNeeded")}
        options={[
          { v: 0, label: t("remoteId.setup.off") },
          { v: 1, label: t("remoteId.setup.on") },
        ]}
      />
      {!!enable && (
        <>
          <ParamSelect
            name="DID_MAVPORT"
            label={t("remoteId.setup.mavPort")}
            help={t("remoteId.setup.mavPortHelp")}
            options={[-1, 0, 1, 2, 3, 4, 5, 6].map((v) => ({ v, label: v < 0 ? t("remoteId.setup.none") : `SERIAL${v}` }))}
          />
          <ParamSelect
            name="DID_CANDRIVER"
            label={t("remoteId.setup.canDriver")}
            help={t("remoteId.setup.canDriverHelp")}
            options={[0, 1, 2].map((v) => ({ v, label: v === 0 ? t("remoteId.setup.none") : `CAN ${v}` }))}
          />
          {(port ?? -1) < 0 && (can ?? 0) === 0 && <Notice tone="warn">{t("remoteId.setup.noPort")}</Notice>}
          {options !== undefined && <OptionBits value={options} />}
          <ParamNumber name="DID_BARO_ACC" label={t("remoteId.setup.baroAcc")} help={t("remoteId.setup.baroAccHelp")} unit="m" step={0.5} min={-1} max={150} />
        </>
      )}
    </>
  );
}

/** DID_OPTIONS: enforce at arming, allow non-GPS position, lock the id. */
function OptionBits({ value }: { value: number }) {
  const { t } = useTranslation();
  const toggle = async (i: number) => {
    const on = (value & (1 << i)) !== 0;
    // Locking writes the first serial number into the flight controller for good.
    if (!on && i === 2 && !(await ask({ key: "remoteIdLock", danger: true }))) return;
    await setParamBit("DID_OPTIONS", i, !on, null);
  };
  return (
    <Row label={t("remoteId.setup.options")} help={t("remoteId.setup.optionsHelp")} name="DID_OPTIONS">
      <div className="flex flex-wrap gap-1 justify-end max-w-[340px]">
        {[0, 1, 2].map((i) => {
          const on = (value & (1 << i)) !== 0;
          return (
            <button key={i} className={`btn h-5 px-1.5 text-[10.5px] ${on ? "btn-primary" : ""}`} aria-pressed={on} title={t(`remoteId.setup.opt.${i}Help`)} onClick={() => void toggle(i)}>
              {t(`remoteId.setup.opt.${i}`)}
            </button>
          );
        })}
      </div>
    </Row>
  );
}

function Px4Params() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  return (
    <>
      <SectionTitle>{t("remoteId.setup.vehicle")}</SectionTitle>
      <MetaParam name="COM_ARM_ODID" label={t("remoteId.setup.px4Arm")} />
    </>
  );
}

/** The aircraft's own id, for the vehicle on screen (by system id). */
function AircraftId() {
  const { t } = useTranslation();
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const view = useRemoteId((s) => s.view);
  const list = useRidPrefs((s) => s.basicIds);
  const saved = list.find((b) => b.sysid === sysid);
  const [idType, setIdType] = useState(saved?.id_type ?? 1);
  const [uaType, setUaType] = useState(saved?.ua_type ?? view?.suggested_ua_type ?? 2);
  const [id, setId] = useState(saved?.uas_id ?? "");
  useEffect(() => {
    setIdType(saved?.id_type ?? 1);
    setUaType(saved?.ua_type ?? view?.suggested_ua_type ?? 2);
    setId(saved?.uas_id ?? "");
    // A different vehicle, or the saved id changed elsewhere.
  }, [sysid, saved?.id_type, saved?.ua_type, saved?.uas_id, view?.suggested_ua_type]);
  if (!sysid) return null;
  const problem = id.trim() ? uasIdProblem(idType, id.trim()) : null;
  const save = (next: { id_type?: number; ua_type?: number; uas_id?: string }) => {
    const b = { sysid, id_type: next.id_type ?? idType, ua_type: next.ua_type ?? uaType, uas_id: (next.uas_id ?? id).trim() };
    if (b.uas_id && uasIdProblem(b.id_type, b.uas_id)) return;
    useRidPrefs.getState().set({ basicIds: withBasicId(list, b) });
    refreshRemoteId();
  };
  return (
    <>
      <SectionTitle>{t("remoteId.setup.aircraft", { sysid })}</SectionTitle>
      <Lead>{t("remoteId.setup.aircraftLead")}</Lead>
      <Row label={t("remoteId.setup.uaType")}>
        <select
          className="input h-6"
          value={uaType}
          onChange={(e) => {
            const v = Number(e.target.value);
            setUaType(v);
            save({ ua_type: v });
          }}
        >
          {UA_TYPES.map((v) => (
            <option key={v} value={v}>
              {t(`remoteId.ua.${v}`)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("remoteId.setup.idType")}>
        <select
          className="input h-6"
          value={idType}
          onChange={(e) => {
            const v = Number(e.target.value);
            setIdType(v);
            save({ id_type: v });
          }}
        >
          {ID_TYPES.map((v) => (
            <option key={v} value={v}>
              {t(`remoteId.idType.${v}`)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("remoteId.setup.uasId")} help={problem ? t(`remoteId.why.id.${problem}`) : t(idType === 1 ? "remoteId.setup.serialHelp" : "remoteId.setup.uasIdHelp")}>
        <input
          className={`input h-6 w-[190px] font-mono ${problem ? "ring-1 ring-bad" : ""}`}
          value={id}
          maxLength={20}
          spellCheck={false}
          placeholder={t("remoteId.setup.uasIdPlaceholder")}
          onChange={(e) => setId(idType === 1 ? e.target.value.toUpperCase() : e.target.value)}
          onBlur={() => save({})}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </Row>
    </>
  );
}

function Operator() {
  const { t } = useTranslation();
  const p = useRidPrefs();
  const armed = useApp((s) => s.t?.armed ?? false);
  const [opId, setOpId] = useState(p.operatorId);
  const [selfId, setSelfId] = useState(p.selfId);
  useEffect(() => setOpId(p.operatorId), [p.operatorId]);
  useEffect(() => setSelfId(p.selfId), [p.selfId]);
  const problem = operatorIdProblem(p.region, opId);
  const broadcast = operatorIdBroadcast(p.region, opId);
  const setEnabled = (on: boolean) => {
    if (on) return p.set({ enabled: true });
    void guard({ kind: "remoteIdOff" }, () => p.set({ enabled: false }));
  };
  return (
    <>
      <SectionTitle>{t("remoteId.setup.operator")}</SectionTitle>
      <Row label={t("remoteId.setup.send")} help={t("remoteId.setup.sendHelp")}>
        <button className={`btn h-6 ${p.enabled ? "btn-primary" : ""}`} aria-pressed={p.enabled} onClick={() => setEnabled(!p.enabled)}>
          {p.enabled ? t("remoteId.setup.on") : t("remoteId.setup.off")}
        </button>
      </Row>
      {!p.enabled && <Notice tone="warn">{armed ? t("remoteId.setup.offArmed") : t("remoteId.setup.offNote")}</Notice>}
      <Row label={t("remoteId.setup.region")} help={t(`remoteId.setup.regionHelp.${p.region}`)}>
        <div className="flex gap-1">
          {REGIONS.map((r) => (
            <button key={r} className={`btn h-6 ${p.region === r ? "btn-primary" : ""}`} aria-pressed={p.region === r} onClick={() => p.set({ region: r })}>
              {t(`remoteId.region.${r}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row
        label={t("remoteId.setup.operatorId")}
        help={problem ? t(`remoteId.why.id.${problem}`) : broadcast && (p.region === "eu" || broadcast !== opId.trim()) ? t("remoteId.setup.euBroadcast", { id: broadcast }) : t(`remoteId.setup.operatorIdHelp.${p.region}`)}
      >
        <input
          className={`input h-6 w-[190px] font-mono ${problem ? "ring-1 ring-bad" : ""}`}
          value={opId}
          maxLength={24}
          spellCheck={false}
          autoComplete="off"
          placeholder={p.region === "eu" ? "FIN87astrdge12k8-xyz" : ""}
          onChange={(e) => setOpId(e.target.value)}
          onBlur={() => p.set({ operatorId: opId.trim() })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </Row>
      <Row label={t("remoteId.setup.selfId")} help={t("remoteId.setup.selfIdHelp")}>
        <input
          className="input h-6 w-[190px]"
          value={selfId}
          maxLength={23}
          onChange={(e) => setSelfId(e.target.value.replace(/[^\x20-\x7e]/g, "").slice(0, 23))}
          onBlur={() => p.set({ selfId: cleanSelfId(selfId) })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </Row>
      {p.region === "eu" && (
        <>
          <Row label={t("remoteId.setup.euCategory")}>
            <select className="input h-6" value={p.euCategory} onChange={(e) => p.set({ euCategory: Number(e.target.value) })}>
              {EU_CATEGORIES.map((v) => (
                <option key={v} value={v}>
                  {t(`remoteId.euCategory.${v}`)}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t("remoteId.setup.euClass")}>
            <select className="input h-6" value={p.euClass} onChange={(e) => p.set({ euClass: Number(e.target.value) })}>
              {EU_CLASSES.map((v) => (
                <option key={v} value={v}>
                  {v === 0 ? t("remoteId.euCategory.0") : `C${v - 1}`}
                </option>
              ))}
            </select>
          </Row>
        </>
      )}
    </>
  );
}

function OperatorLocation() {
  const { t } = useTranslation();
  const p = useRidPrefs();
  const fix = useFollow((s) => s.o.ground.fix);
  const src = effectiveLocation(p.region, p.location);
  return (
    <>
      <SectionTitle>{t("remoteId.setup.location")}</SectionTitle>
      <Row label={t("remoteId.setup.locationSource")} help={p.region === "faa" ? t("remoteId.setup.faaLive") : t(`remoteId.setup.srcHelp.${src}`)}>
        <div className="flex gap-1">
          {SOURCES.map((s) => (
            <button
              key={s}
              className={`btn h-6 ${src === s ? "btn-primary" : ""}`}
              aria-pressed={src === s}
              disabled={p.region === "faa" && s !== "live"}
              onClick={() => p.set({ location: s })}
            >
              {t(`remoteId.why.src.${s}`)}
            </button>
          ))}
        </div>
      </Row>
      {src === "live" && (
        <div className="mx-3 mb-2 rounded-lg border border-line">
          <YourPositionSection />
        </div>
      )}
      {src === "fixed" && <FixedPoint fixLat={fix?.lat} fixLon={fix?.lon} fixAlt={fix?.altMsl ?? undefined} />}
    </>
  );
}

function FixedPoint({ fixLat, fixLon, fixAlt }: { fixLat?: number; fixLon?: number; fixAlt?: number }) {
  const { t } = useTranslation();
  const p = useRidPrefs();
  // Primitives only: an object made in the selector would re-render forever.
  const hasHome = useApp((s) => !!s.t?.has_home);
  const homeLat = useApp((s) => s.t?.home_lat ?? 0);
  const homeLon = useApp((s) => s.t?.home_lon ?? 0);
  const home = hasHome ? { lat: homeLat, lon: homeLon } : null;
  const shown = (v: number, d: number) => (Number.isFinite(v) ? v.toFixed(d) : "");
  const shownAlt = (v: number) => (Number.isFinite(v) ? String(+v.toFixed(2)) : "");
  const [lat, setLat] = useState(shown(p.fixedLat, 7));
  const [lon, setLon] = useState(shown(p.fixedLon, 7));
  const [alt, setAlt] = useState(shownAlt(p.fixedAlt));
  useEffect(() => {
    setLat(shown(p.fixedLat, 7));
    setLon(shown(p.fixedLon, 7));
    setAlt(shownAlt(p.fixedAlt));
  }, [p.fixedLat, p.fixedLon, p.fixedAlt]);
  const commit = () => {
    if (!lat.trim() && !lon.trim()) return;
    const typed = typedPoint(lat, lon, alt);
    if (typed === "point") return useApp.getState().toast("warn", t("remoteId.setup.badPoint"));
    if (typed === "alt") return useApp.getState().toast("warn", t("sik.err.invalid", { detail: `${t("remoteId.setup.alt")} "${alt.trim()}"` }));
    p.set(typed);
  };
  const use = (la: number, lo: number, al?: number) => p.set({ fixedLat: la, fixedLon: lo, fixedAlt: al ?? NaN });
  return (
    <Row label={t("remoteId.setup.point")} help={t("remoteId.setup.pointHelp")}>
      <div className="flex flex-col items-end gap-1">
        {/* Read when all three are left, not while going from one to the next. */}
        <div className="flex gap-1" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && commit()}>
          <input className="input h-6 w-[96px] num" value={lat} placeholder={t("remoteId.setup.lat")} onChange={(e) => setLat(e.target.value)} />
          <input className="input h-6 w-[100px] num" value={lon} placeholder={t("remoteId.setup.lon")} onChange={(e) => setLon(e.target.value)} />
          <input className="input h-6 w-[56px] num" value={alt} placeholder={t("remoteId.setup.alt")} onChange={(e) => setAlt(e.target.value)} />
        </div>
        <div className="flex gap-1">
          <button className="btn h-5 px-1.5 text-[10.5px]" disabled={fixLat === undefined || fixLon === undefined} onClick={() => fixLat !== undefined && fixLon !== undefined && use(fixLat, fixLon, fixAlt)}>
            {t("remoteId.setup.useMine")}
          </button>
          <button className="btn h-5 px-1.5 text-[10.5px]" disabled={!home} onClick={() => home && use(home.lat, home.lon)}>
            {t("remoteId.setup.useHome")}
          </button>
        </div>
      </div>
    </Row>
  );
}
