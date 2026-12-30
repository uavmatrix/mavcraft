// Setup › Radio for iNav and Betaflight boards: the receiver type and
// protocol, the channel map, the stick range and live channel bars.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Save, Undo2 } from "lucide-react";
import { core, type MspRxSetup, type MspSetting } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { BF_RX_TYPES, MAP_PRESETS, isSerialRx, mapToString, presetString, receiverSettingNames, stringToMap } from "../../../lib/mspReceiver";
import { noteMspRestart } from "../../../lib/mspRestart";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead, pct, useLiveFrame } from "../common";
import { RestartNote } from "./RestartNote";

type Msg = { ok: boolean; text: string } | null;
type Edit = { settings: Record<string, string | null>; map: number[]; rxType: string | null };

/** Settings read when the board starts (rxInit; RSSI picks its source there): a change needs a restart. */
const AT_BOOT = ["receiver_type", "serialrx_provider", "serialrx_inverted", "serialrx_halfduplex", "rx_spi_protocol", "rssi_channel"];

const toEdit = (r: MspRxSetup): Edit => ({ settings: Object.fromEntries(r.settings.map((s) => [s.name, s.value])), map: r.map, rxType: r.rx_type });

export function MspReceiverPage() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const names = receiverSettingNames(fw);
  const [board, setBoard] = useState<MspRxSetup | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  // A save that failed part way: changes may be in the board's memory only.
  const [pending, setPending] = useState(false);
  // A boot-time change written before a save failed: the reload makes it the
  // baseline, so remember that the board still needs a restart once saved.
  const [bootPending, setBootPending] = useState(false);
  const key = names.join(",");

  const load = useCallback(async () => {
    try {
      const r = await core.mspReceiver(key.split(","));
      setBoard(r);
      setEdit(toEdit(r));
      return null;
    } catch (e) {
      return errorText(e);
    }
  }, [key]);
  useEffect(() => {
    void load().then((err) => err && setMsg({ ok: false, text: err }));
  }, [load]);

  if (!board || !edit) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.rx.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load().then((err) => setMsg(err ? { ok: false, text: err } : null))}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const byName = Object.fromEntries(board.settings.map((s) => [s.name, s])) as Record<string, MspSetting>;
  const has = (n: string) => byName[n]?.value != null;
  const from = toEdit(board);
  const changedSettings = Object.keys(edit.settings).filter((n) => edit.settings[n] !== from.settings[n] && edit.settings[n] != null);
  const mapChanged = edit.map.join() !== board.map.join();
  const typeChanged = fw === "betaflight" && edit.rxType !== board.rx_type && edit.rxType != null;
  const dirty = changedSettings.length > 0 || mapChanged || typeChanged || pending;
  const set = (patch: Partial<Edit>) => {
    setMsg(null);
    setEdit({ ...edit, ...patch });
  };
  const setSetting = (n: string, v: string) => set({ settings: { ...edit.settings, [n]: v } });

  const save = async () => {
    const sysid = useApp.getState().t?.sysid;
    setBusy(true);
    setMsg(null);
    const want = edit;
    const sent = changedSettings;
    const boot = sent.some((n) => AT_BOOT.includes(n)) || typeChanged || bootPending;
    try {
      // Set, save and read back in one call, pinned to this board.
      const back = await core.mspApplyReceiver({ settings: sent.map((n) => [n, want.settings[n]!] as [string, string]), map: mapChanged ? want.map : null, rx_type: typeChanged ? want.rxType : null }, names);
      setBoard(back);
      setEdit(toEdit(back));
      setPending(false);
      const got = toEdit(back);
      const kept = sent.every((n) => got.settings[n] === want.settings[n]) && (!mapChanged || got.map.join() === want.map.join()) && (!typeChanged || got.rxType === want.rxType);
      if (boot && kept && sysid !== undefined) noteMspRestart(sysid, "radio");
      setBootPending(boot && !kept);
      setMsg(kept ? { ok: true, text: t("setup.msp.rx.saved") } : { ok: false, text: t("setup.msp.rx.notKept") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      if (boot) setBootPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const inavType = edit.settings.receiver_type;
  const serial = isSerialRx(fw, inavType, edit.rxType);
  const bfTypes = edit.rxType && !BF_RX_TYPES.includes(edit.rxType) ? [edit.rxType, ...BF_RX_TYPES] : BF_RX_TYPES;
  const disabled = busy || armed;

  return (
    <div>
      <Lead>{t("setup.msp.rx.lead")}</Lead>
      <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-dim">
        <span className="flex-1">{t("setup.msp.rx.note")}</span>
        {armed && <span className="text-warn">{t("setup.msp.rx.armedNoEdit")}</span>}
        <button className="btn h-7 px-3" disabled={!dirty || busy} onClick={() => (setMsg(null), setEdit(from))}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || disabled} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      <RestartNote page="radio" text={t("setup.msp.rx.restart")} />

      <SectionTitle>{t("setup.msp.rx.receiver")}</SectionTitle>
      <Rows>
        {fw === "betaflight" ? (
          <Row label={t("setup.msp.rx.type")}>
            <select className="input h-6 px-1 text-xs" aria-label={t("setup.msp.rx.type")} value={edit.rxType ?? ""} disabled={disabled} onChange={(e) => set({ rxType: e.target.value })}>
              {edit.rxType == null && <option value="">{t("setup.msp.rx.none")}</option>}
              {bfTypes.map((v) => (
                <option key={v} value={v}>
                  {t(`setup.msp.rx.bfType.${v}`, { defaultValue: v })}
                </option>
              ))}
            </select>
          </Row>
        ) : (
          has("receiver_type") && <Field s={byName.receiver_type} label={t("setup.msp.rx.type")} value={edit.settings.receiver_type} disabled={disabled} onChange={(v) => setSetting("receiver_type", v)} />
        )}
        {serial && has("serialrx_provider") && <Field s={byName.serialrx_provider} label={t("setup.msp.rx.provider")} value={edit.settings.serialrx_provider} disabled={disabled} onChange={(v) => setSetting("serialrx_provider", v)} />}
        {serial && has("serialrx_inverted") && <Field s={byName.serialrx_inverted} label={t("setup.msp.rx.inverted")} value={edit.settings.serialrx_inverted} disabled={disabled} onChange={(v) => setSetting("serialrx_inverted", v)} />}
        {serial && has("serialrx_halfduplex") && <Field s={byName.serialrx_halfduplex} label={t("setup.msp.rx.halfDuplex")} value={edit.settings.serialrx_halfduplex} disabled={disabled} onChange={(v) => setSetting("serialrx_halfduplex", v)} />}
        {fw === "betaflight" && edit.rxType === "SPI" && has("rx_spi_protocol") && <Field s={byName.rx_spi_protocol} label={t("setup.msp.rx.spiProtocol")} value={edit.settings.rx_spi_protocol} disabled={disabled} onChange={(v) => setSetting("rx_spi_protocol", v)} />}
        {serial && fw === "betaflight" && !has("serialrx_provider") && <p className="col-span-2 text-[11px] text-dim">{t("setup.msp.rx.noSerialRx")}</p>}
      </Rows>
      <p className="px-3 pt-1 text-[10.5px] text-dim">{t("setup.msp.rx.typeNote")}</p>

      <SectionTitle>{t("setup.msp.rx.map")}</SectionTitle>
      <MapEditor map={edit.map} disabled={disabled} onChange={(map) => set({ map })} />

      <SectionTitle>{t("setup.msp.rx.channels")}</SectionTitle>
      <ChannelBars minCheck={num(edit.settings.min_check)} maxCheck={num(edit.settings.max_check)} />

      <SectionTitle>{t("setup.msp.rx.range")}</SectionTitle>
      <Rows>
        {(["min_check", "max_check", "rx_min_usec", "rx_max_usec", "rssi_channel"] as const).map(
          (n) => has(n) && <Field key={n} s={byName[n]} label={t(`setup.msp.rx.s.${n}`)} hint={t(`setup.msp.rx.h.${n}`)} value={edit.settings[n]} disabled={disabled} onChange={(v) => setSetting(n, v)} />,
        )}
      </Rows>
    </div>
  );
}

const num = (v: string | null | undefined) => (v != null && v !== "" && isFinite(Number(v)) ? Number(v) : null);

function Rows({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid gap-x-3 gap-y-1.5 px-3 items-center text-xs" style={{ gridTemplateColumns: "minmax(130px,200px) minmax(120px,240px) 1fr" }}>
      {children}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <>
      <span>{label}</span>
      {children}
      <span className="text-[10.5px] text-dim">{hint}</span>
    </>
  );
}

/** One setting by name: a list for lookups, else a number within the board's range. */
function Field({ s, label, hint, value, disabled, onChange }: { s: MspSetting; label: string; hint?: string; value: string | null | undefined; disabled: boolean; onChange: (v: string) => void }) {
  const v = value ?? "";
  if (s.values.length) {
    return (
      <Row label={label} hint={hint}>
        <select className="input h-6 px-1 text-xs" aria-label={label} value={v} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          {!s.values.includes(v) && <option value={v}>{v}</option>}
          {s.values.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
      </Row>
    );
  }
  return (
    <Row label={label} hint={hint}>
      <NumInput label={label} value={v} min={s.min} max={s.max} disabled={disabled} onCommit={onChange} />
    </Row>
  );
}

function NumInput({ label, value, min, max, disabled, onCommit }: { label: string; value: string; min: number | null; max: number | null; disabled: boolean; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n)) return setText(value);
    const c = Math.max(min ?? n, Math.min(max ?? n, n));
    if (String(c) !== value) onCommit(String(c));
    setText(String(c));
  };
  return (
    <input
      className="input h-6 px-1 num text-end text-xs w-24"
      type="number"
      aria-label={label}
      min={min ?? undefined}
      max={max ?? undefined}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** Channel order: a preset or the letters typed, by input channel. */
function MapEditor({ map, disabled, onChange }: { map: number[]; disabled: boolean; onChange: (m: number[]) => void }) {
  const { t } = useTranslation();
  const now = mapToString(map);
  const [text, setText] = useState(now);
  const [bad, setBad] = useState(false);
  useEffect(() => (setText(now), setBad(false)), [now]);
  const preset = MAP_PRESETS.find((p) => presetString(p, map.length) === now) ?? "";
  const commit = (s: string) => {
    const m = stringToMap(s, map.length);
    if (!m) return setBad(true);
    setBad(false);
    if (m.join() !== map.join()) onChange(m);
  };
  return (
    <div className="px-3 flex flex-wrap items-center gap-2 text-xs">
      <select className="input h-6 px-1 text-xs" value={preset} disabled={disabled} aria-label={t("setup.msp.rx.preset")} onChange={(e) => e.target.value && commit(presetString(e.target.value, map.length))}>
        <option value="">{t("setup.msp.rx.custom")}</option>
        {MAP_PRESETS.map((p) => (
          <option key={p} value={p}>
            {presetString(p, map.length)}
          </option>
        ))}
      </select>
      <input
        className={`input h-6 px-1 text-xs font-mono w-24 uppercase ${bad ? "border-bad" : ""}`}
        value={text}
        maxLength={map.length}
        disabled={disabled}
        aria-label={t("setup.msp.rx.mapLetters")}
        onChange={(e) => (setText(e.target.value), setBad(false))}
        onBlur={() => commit(text)}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      <span className={`text-[10.5px] ${bad ? "text-bad" : "text-dim"}`}>{bad ? t("setup.msp.rx.mapBad", { n: map.length }) : t("setup.msp.rx.mapHint")}</span>
    </div>
  );
}

/** Live channel values as the board sees them, after the map: roll, pitch, yaw, throttle, then AUX. */
function ChannelBars({ minCheck, maxCheck }: { minCheck: number | null; maxCheck: number | null }) {
  const { t } = useTranslation();
  const n = useApp((s) => Math.min(18, s.t?.rc?.length ?? 0));
  const bars = useRef<(HTMLDivElement | null)[]>([]);
  const vals = useRef<(HTMLSpanElement | null)[]>([]);
  useLiveFrame((tel) => {
    for (let i = 0; i < n; i++) {
      const v = tel.rc?.[i] ?? 0;
      const bar = bars.current[i];
      if (bar) {
        bar.style.left = v ? pct(Math.min(v, 1500)) : "50%";
        bar.style.width = v ? `calc(${pct(Math.max(v, 1500))} - ${pct(Math.min(v, 1500))})` : "0";
      }
      const el = vals.current[i];
      if (el) el.textContent = v ? String(v) : "–";
    }
  });
  if (n === 0) return <p className="px-3 text-[11px] text-dim">{t("setup.msp.rx.noChannels")}</p>;
  const label = (i: number) => (i < 4 ? t(`setup.msp.rx.fn.${"rpyt"[i]}`) : t("setup.msp.rx.auxN", { n: i - 3 }));
  return (
    <div className="grid gap-x-2 gap-y-1 px-3 items-center text-[11px]" style={{ gridTemplateColumns: "80px 1fr 40px" }}>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="contents">
          <span className="text-dim">{label(i)}</span>
          <div className="relative h-2.5 rounded-sm bg-raised overflow-hidden">
            {minCheck != null && <div className="absolute top-0 bottom-0 w-px bg-dim/60" style={{ left: pct(minCheck) }} title={t("setup.msp.rx.s.min_check")} />}
            {maxCheck != null && <div className="absolute top-0 bottom-0 w-px bg-dim/60" style={{ left: pct(maxCheck) }} title={t("setup.msp.rx.s.max_check")} />}
            <div className="absolute top-0 bottom-0 left-1/2 w-px bg-dim/40" />
            <div ref={(el) => void (bars.current[i] = el)} className="absolute top-0 bottom-0 bg-primary" />
          </div>
          <span ref={(el) => void (vals.current[i] = el)} className="num text-end">
            –
          </span>
        </div>
      ))}
    </div>
  );
}
