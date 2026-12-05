// Camera settings inside the payload panel: a one-line footer (storage left,
// Settings toggle) that unfolds into the settings the camera's definition
// file describes, as compact rows (label left, control right), and its
// storage with Format. What applies and which choices are left comes from the
// core; changes go through lib/cameraSettings.ts.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, HardDrive, LoaderCircle, RotateCcw, SlidersHorizontal, TriangleAlert, Eraser } from "lucide-react";
import { core, type CameraSetting, type CameraStorage, type CameraValue, type CameraView, type PartRef } from "../lib/core";
import { fmtSize, formatStorage, optionIndex, setSetting, showValue, snap, usedShare, useCameraSettings } from "../lib/cameraSettings";
import { refOf, send } from "../lib/payload";

/** The footer and, when open, the settings. Nothing when the camera has neither. */
export function CameraSettings({ c }: { c: CameraView }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = refOf(c);
  const view = useCameraSettings(ref, open);
  const hasDef = c.settings !== "none";
  const card = (view?.storage ?? c.storage)[0] ?? null;
  if (!hasDef && !card) return null;
  const status = view?.status ?? c.settings;

  return (
    <div className="px-2.5 pt-2">
      <div className="flex items-center gap-1.5 h-6">
        {card && <StorageChip s={card} />}
        {(hasDef || card) && (
          <button
            className={`btn h-6 px-2 ml-auto text-[11px] gap-1 ${open ? "border-primary/60 text-primary" : ""}`}
            aria-expanded={open}
            title={t("payload.settingsHint")}
            onClick={() => setOpen(!open)}
          >
            {status === "loading" ? <LoaderCircle size={11} className="animate-spin text-dim" /> : status === "failed" ? <TriangleAlert size={11} className="text-warn" /> : <SlidersHorizontal size={11} />}
            {t("payload.settings")}
            <ChevronDown size={10} className={`transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        )}
      </div>
      {open && (
        <div className="mt-1.5 rounded-md border border-line/70 bg-[color-mix(in_oklch,var(--bg),transparent_40%)]">
          {status === "loading" || !view ? (
            <Note>{t("payload.settingsLoading")}</Note>
          ) : status === "failed" ? (
            <Note warn title={view.error ?? undefined}>
              {t("payload.settingsFailed")}
              {view.error && <span className="block text-[10px] text-dim truncate">{view.error}</span>}
            </Note>
          ) : status === "none" ? (
            <Note>{t("payload.settingsNone")}</Note>
          ) : (
            <>
              <div className="max-h-[264px] overflow-y-auto py-0.5">
                {view.settings.map((s) => (
                  <Row key={s.name} s={s} part={ref} />
                ))}
              </div>
              {view.waiting > 0 && <div className="px-2 pb-1 text-[10px] text-dim">{t("payload.settingsWaiting", { count: view.waiting })}</div>}
            </>
          )}
          {view && view.storage.length > 0 && (
            <div className="border-t border-line/60 px-2 py-1.5 grid gap-1.5">
              {view.storage.map((s) => (
                <Storage key={s.id} s={s} part={ref} />
              ))}
            </div>
          )}
          {view?.status === "ready" && (
            <div className="border-t border-line/60 px-2 py-1 flex">
              <button className="btn h-5 px-1.5 text-[10.5px] ml-auto" title={t("payload.settingsResetHint")} onClick={() => void send(() => core.cameraResetSettings(ref))}>
                <RotateCcw size={10} /> {t("payload.settingsReset")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Note({ children, warn, title }: { children: React.ReactNode; warn?: boolean; title?: string }) {
  return (
    <div className={`px-2 py-2 text-[11px] leading-snug ${warn ? "text-warn" : "text-dim"}`} title={title}>
      {children}
    </div>
  );
}

function StorageChip({ s }: { s: CameraStorage }) {
  const { t } = useTranslation();
  const name = s.name || t(`payload.storageKind.${s.kind}`);
  const text = s.status === "ready" ? fmtSize(s.available) : s.status === "empty" ? t("payload.storageEmpty") : s.status === "unformatted" ? t("payload.storageUnformatted") : t("payload.storageUnsupported");
  const low = s.status === "ready" && s.total > 0 && s.available / s.total < 0.1;
  return (
    <span className={`flex items-center gap-1 text-[10.5px] num ${s.status !== "ready" || low ? "text-warn" : "text-muted"}`} title={s.status === "ready" ? `${name}: ${t("payload.storageFree", { free: fmtSize(s.available), total: fmtSize(s.total) })}` : name}>
      <HardDrive size={11} className="shrink-0" />
      {text}
    </span>
  );
}

function Storage({ s, part }: { s: CameraStorage; part: PartRef }) {
  const { t } = useTranslation();
  const name = s.name || t(`payload.storageKind.${s.kind}`);
  const share = usedShare(s);
  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-0.5">
      <span className="text-[10.5px] truncate">
        {name}
        <span className="num text-dim ml-1.5">{s.status === "ready" ? t("payload.storageFree", { free: fmtSize(s.available), total: fmtSize(s.total) }) : s.status === "empty" ? t("payload.storageEmpty") : t("payload.storageUnformatted")}</span>
      </span>
      <button
        className="btn h-5 px-1.5 text-[10.5px] row-span-2 hover:text-bad"
        disabled={s.status === "empty" || s.status === "not_supported"}
        title={t("payload.formatHint", { name })}
        onClick={() => void formatStorage(part, s, name)}
      >
        <Eraser size={10} /> {t("payload.format")}
      </button>
      <div className="h-1 rounded-full bg-line overflow-hidden">
        <div className={`h-full rounded-full ${share > 0.9 ? "bg-warn" : "bg-primary"}`} style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

/** One setting: its label, and the control its type calls for. */
function Row({ s, part }: { s: CameraSetting; part: PartRef }) {
  // The value being written, shown until the camera confirms it.
  const [pending, setPending] = useState<CameraValue | null>(null);
  const write = async (v: CameraValue) => {
    setPending(v);
    await setSetting(part, s.name, v);
    setPending(null);
  };
  const value = pending ?? s.value;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_136px] items-center gap-2 px-2 min-h-[26px]">
      <span className="text-[10.5px] text-muted truncate" title={s.label === s.name ? s.name : `${s.label} (${s.name})`}>
        {s.label}
      </span>
      <div className={`flex items-center justify-end min-w-0 ${pending !== null ? "opacity-60" : ""}`}>
        {s.readonly ? <span className="num text-[11px] truncate">{showValue(s, value)}</span> : <Control s={s} value={value} write={write} />}
      </div>
    </div>
  );
}

function Control({ s, value, write }: { s: CameraSetting; value: CameraValue | null; write: (v: CameraValue) => void }) {
  const { t } = useTranslation();
  switch (s.control) {
    case "select": {
      const i = optionIndex(s, value);
      return (
        <label className="relative flex items-center w-full">
          <select
            className="w-full appearance-none h-[22px] rounded border border-line bg-raised/70 pl-1.5 pr-5 text-[11px] truncate cursor-pointer outline-hidden focus-visible:border-primary"
            aria-label={s.label}
            value={i < 0 ? "" : String(i)}
            onChange={(e) => {
              const o = s.options[Number(e.target.value)];
              if (o) write(o.value);
            }}
          >
            {i < 0 && <option value="">—</option>}
            {s.options.map((o, k) => (
              <option key={k} value={k}>
                {o.label}
              </option>
            ))}
          </select>
          <ChevronDown size={10} className="absolute right-1.5 pointer-events-none text-dim" />
        </label>
      );
    }
    case "toggle":
      return (
        <div className="seg h-[22px]" role="group" aria-label={s.label}>
          <button data-on={value === 0} onClick={() => value !== 0 && write(0)}>
            {t("payload.off")}
          </button>
          <button data-on={value === 1} onClick={() => value !== 1 && write(1)}>
            {t("payload.on")}
          </button>
        </div>
      );
    case "slider":
      return <SliderControl s={s} value={typeof value === "number" ? value : null} write={write} />;
    case "number":
    case "text":
      return <FieldControl s={s} value={value} write={write} />;
  }
}

/** A range: drag or arrow keys, written when let go. */
function SliderControl({ s, value, write }: { s: CameraSetting; value: number | null; write: (v: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value ?? s.min ?? 0;
  const commit = () => {
    if (draft !== null && draft !== value) write(draft);
    setDraft(null);
  };
  return (
    <div className="flex items-center gap-1.5 w-full">
      <input
        type="range"
        className="flex-1 min-w-0 h-[18px] accent-[var(--primary)] cursor-pointer"
        aria-label={s.label}
        min={s.min ?? undefined}
        max={s.max ?? undefined}
        step={s.step ?? "any"}
        value={shown}
        onChange={(e) => setDraft(snap(Number(e.target.value), s))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <span className="num text-[11px] w-9 text-right">{showValue(s, shown)}</span>
    </div>
  );
}

/** A free number or text: written on Enter or when leaving the field. */
function FieldControl({ s, value, write }: { s: CameraSetting; value: CameraValue | null; write: (v: CameraValue) => void }) {
  const text = value === null ? "" : String(value);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const commit = () => {
    if (draft === text) return;
    if (s.control === "number") {
      const n = Number(draft);
      if (draft.trim() === "" || !Number.isFinite(n)) return setDraft(text);
      write(snap(n, s));
    } else write(draft);
  };
  return (
    <input
      className="input h-[22px] w-full text-[11px] px-1.5 num"
      aria-label={s.label}
      inputMode={s.control === "number" ? "decimal" : undefined}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setDraft(text);
      }}
    />
  );
}
