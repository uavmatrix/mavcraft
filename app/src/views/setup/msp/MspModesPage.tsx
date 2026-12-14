// Setup › Modes for iNav and Betaflight boards: which switch position turns
// each flight mode on (mode activation ranges over MSP).
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Save, Trash2 } from "lucide-react";
import { core, type MspModeRange, type MspModeSetup } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { AUX_COUNT, RANGE_MAX, RANGE_MIN, RANGE_STEP, freeSlot, inRange, newRange, snap, trackPct, UNUSED, usedSlots } from "../../../lib/mspModes";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead, useLiveFrame } from "../common";

export function MspModesPage() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const mode = useVehicle((v) => v.mode, "");
  const [setup, setSetup] = useState<MspModeSetup | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    setMsg(null);
    try {
      setSetup(await core.mspModes());
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const write = async (slot: number, range: MspModeRange) => {
    if (!setup) return;
    setBusy(true);
    setMsg(null);
    try {
      await core.mspSetModeRange(slot, range);
      setSetup({ ...setup, ranges: setup.ranges.map((r, i) => (i === slot ? range : r)) });
      setDirty(true);
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      // What the board holds now.
      void load();
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      await core.mspSave();
      setDirty(false);
      setMsg({ ok: true, text: t("setup.msp.saved") });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  if (!setup) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load()}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const rows = usedSlots(setup);
  const free = freeSlot(setup);
  const locked = armed || busy;
  return (
    <div>
      <Lead>{t("setup.msp.modesLead")}</Lead>
      <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-dim">
        <span>
          {t("setup.modes.current")} <b className="text-fg">{mode ? t(`mode.${mode}`, { defaultValue: mode }) : "–"}</b>
        </span>
        <span className="flex-1" />
        {armed && <span className="text-warn">{t("setup.msp.armedNoEdit")}</span>}
        {dirty && <span className="text-warn">{t("setup.msp.unsaved")}</span>}
        <button className="btn btn-primary h-7 px-3" disabled={locked || !dirty} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
      <div className="grid gap-x-2 gap-y-1 px-3 items-center text-xs" style={{ gridTemplateColumns: "10px minmax(120px,170px) 130px 1fr 64px 64px 24px" }}>
        <span />
        <span className="text-dim text-[10.5px]">{t("setup.msp.mode")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.channel")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.range")}</span>
        <span className="text-dim text-[10.5px] text-end">µs</span>
        <span className="text-dim text-[10.5px] text-end">µs</span>
        <span />
        {rows.map(({ slot, range }) => (
          <RangeRow key={slot} setup={setup} range={range} fw={fw} disabled={locked} onChange={(r) => void write(slot, r)} onRemove={() => void write(slot, UNUSED)} />
        ))}
      </div>
      {rows.length === 0 && <p className="px-3 py-2 text-[11px] text-muted">{t("setup.msp.noRanges")}</p>}
      <div className="px-3 py-2">
        {free === null ? (
          <span className="text-[11px] text-dim">{t("setup.msp.full", { n: setup.ranges.length })}</span>
        ) : (
          <button className="btn h-7 px-3" disabled={locked} onClick={() => void write(free, newRange(setup))}>
            <Plus size={13} /> {t("setup.msp.addRange")}
          </button>
        )}
      </div>
    </div>
  );
}

function RangeRow({ setup, range, fw, disabled, onChange, onRemove }: { setup: MspModeSetup; range: MspModeRange; fw: string | null | undefined; disabled: boolean; onChange: (r: MspModeRange) => void; onRemove: () => void }) {
  const { t } = useTranslation();
  const dot = useRef<HTMLSpanElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  // The channel's live value and whether it turns this range on.
  useLiveFrame((tel) => {
    const us = tel.rc?.[range.aux + 4];
    const on = inRange(us, range, fw);
    if (dot.current) dot.current.dataset.on = String(on);
    if (marker.current) {
      marker.current.style.display = us ? "" : "none";
      if (us) marker.current.style.left = `${trackPct(us)}%`;
    }
  });
  const lo = trackPct(range.start_us);
  const hi = trackPct(range.end_us);
  const known = setup.modes.some((m) => m.id === range.mode);
  return (
    <>
      <span ref={dot} className="w-2 h-2 rounded-full bg-line data-[on=true]:bg-ok" title={t("setup.msp.now")} />
      <select className="input h-6 px-1 text-xs" value={range.mode} disabled={disabled} onChange={(e) => onChange({ ...range, mode: Number(e.target.value) })}>
        {!known && <option value={range.mode}>#{range.mode}</option>}
        {setup.modes.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
      <select className="input h-6 px-1 text-xs" value={range.aux} disabled={disabled} onChange={(e) => onChange({ ...range, aux: Number(e.target.value) })}>
        {Array.from({ length: AUX_COUNT }, (_, aux) => (
          <option key={aux} value={aux}>
            {t("setup.msp.aux", { n: aux + 5, aux: aux + 1 })}
          </option>
        ))}
      </select>
      <div className="relative h-3 rounded bg-raised">
        <span className="absolute inset-y-0 bg-primary/40 rounded" style={{ left: `${lo}%`, width: `${Math.max(0, hi - lo)}%` }} />
        <span ref={marker} className="absolute -top-0.5 -bottom-0.5 w-0.5 bg-fg" style={{ display: "none" }} />
      </div>
      <UsInput value={range.start_us} disabled={disabled} onCommit={(v) => onChange({ ...range, start_us: Math.min(v, snap(range.end_us) - RANGE_STEP) })} />
      <UsInput value={range.end_us} disabled={disabled} onCommit={(v) => onChange({ ...range, end_us: Math.max(v, snap(range.start_us) + RANGE_STEP) })} />
      <button className="btn btn-ghost h-6 w-6 p-0 text-bad" disabled={disabled} onClick={onRemove} title={t("setup.msp.remove")}>
        <Trash2 size={12} />
      </button>
    </>
  );
}

function UsInput({ value, disabled, onCommit }: { value: number; disabled: boolean; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const v = Number(text);
    if (!isFinite(v) || text.trim() === "") return setText(String(value));
    const s = snap(v);
    if (s !== value) onCommit(s);
    else setText(String(value));
  };
  return (
    <input
      className="input h-6 px-1 num text-end text-xs"
      type="number"
      min={RANGE_MIN}
      max={RANGE_MAX}
      step={RANGE_STEP}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}
