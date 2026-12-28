// ArduPilot OSD layout editor: drag items on each screen's character grid,
// switch them on and off, and set how screens switch, units and fonts. Edits
// stay local until Write sends them as one batch of OSD* parameters.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Grid3x3, Search, Settings2, Undo2 } from "lucide-react";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { onRebootSent } from "../../../lib/rebootWatch";
import {
  availableScreens,
  copyLayout,
  drawnBy,
  isParamScreen,
  MAX7456,
  moveItem,
  MSP_DISPLAYPORT,
  OPTION_BITS,
  OSD_TYPES,
  osdState,
  osdUnread,
  overlaps,
  pendingWrites,
  screenGrid,
  screenItems,
  screenListed,
  SWITCH_METHODS,
  UNITS,
  WARNINGS,
  type Draft,
  type OsdGroup,
  type OsdItem,
  type ScreenNo,
} from "../../../lib/osd";
import { useApp, useVehicle } from "../../../lib/store";
import { NumberInput } from "../../../components/NumberInput";
import { ParamsFetching } from "../../../components/VehicleParamsLoading";
import { ConfirmButton } from "../../../components/VehicleActions";
import { OsdCanvas } from "./OsdCanvas";
import { enumOption } from "../../../lib/paramDocs";

const GROUP_ORDER: OsdGroup[] = ["flight", "power", "nav", "link", "other"];
const CHANNELS = [0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];

export function OsdPage() {
  const params = useApp((s) => s.params);
  return osdState(params) === "on" ? <OsdEditor /> : <OsdOff />;
}

/** The vehicle whose OSD was switched on here and not rebooted since: it draws nothing until then. */
const useOsdReboot = create<{ sysid: number | null }>(() => ({ sysid: null }));
onRebootSent((sent) => {
  const sysid = useApp.getState().t?.sysid;
  sent.then(
    () => {
      if (useOsdReboot.getState().sysid === sysid) useOsdReboot.setState({ sysid: null });
    },
    () => {},
  );
});

/** OSD_TYPE is 0: offer to switch it on. The editor takes over once the vehicle has the new type. */
function OsdOff() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [type, setType] = useState(MSP_DISPLAYPORT);
  return (
    <div className="max-w-[640px]">
      <h4 className="px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wider uppercase text-muted">{t("setup.pages.osd")}</h4>
      <p className="px-3 pb-3 text-[12px] text-muted">{t("osd.offLead")}</p>
      <div className="mx-3 rounded-lg border border-line bg-panel p-3 flex flex-wrap items-center gap-2">
        <span className="text-sm">{t("osd.type")}</span>
        <select className="input pe-6" value={type} onChange={(e) => setType(Number(e.target.value))}>
          {OSD_TYPES.filter(([v]) => v !== 0).map(([v]) => (
            <option key={v} value={v}>
              {t(`osd.types.${v}`)}
            </option>
          ))}
        </select>
        <button
          className="btn btn-primary"
          disabled={armed}
          onClick={async () => {
            const sysid = useApp.getState().t?.sysid ?? null;
            if ((await run(core.setParam("OSD_TYPE", type), "osd.enabled")) !== undefined) useOsdReboot.setState({ sysid });
          }}
        >
          {t("osd.enable")}
        </button>
      </div>
    </div>
  );
}

function RebootNotice() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const here = useApp((s) => s.t?.sysid ?? null);
  const waiting = useOsdReboot((s) => s.sysid);
  if (waiting === null || waiting !== here) return null;
  return (
    <div className="flex items-center gap-2 rounded border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[12px]" data-osd-reboot>
      <span className="flex-1">{t("osd.rebootToShow")}</span>
      <ConfirmButton className="btn h-6 shrink-0" disabled={armed} confirmText={t("osd.rebootConfirm")} onConfirm={() => run(core.reboot(), "actions.rebooting")}>
        {t("osd.reboot")}
      </ConfirmButton>
    </div>
  );
}

function OsdEditor() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const screens = availableScreens(params);
  const [screen, setScreen] = useState<ScreenNo>(screens[0] ?? 1);
  const [draft, setDraft] = useState<Draft>({});
  const [history, setHistory] = useState<Draft[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [showGrid, setShowGrid] = useState(true);
  const [ntsc, setNtsc] = useState(false);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState(false);
  const [busy, setBusy] = useState(false);

  // ArduPilot lists the screens once OSD_TYPE is set, and a screen's items once
  // that screen is on, so both are read when the vehicle has them.
  const unread = osdUnread(params);
  const [reading, setReading] = useState(unread);
  useEffect(() => {
    if (!unread) return;
    setReading(true);
    void core
      .refreshParams()
      .catch(() => undefined)
      .finally(() => setReading(false));
  }, [unread]);

  // A screen the vehicle doesn't have (e.g. after reconnecting to another one).
  useEffect(() => {
    if (screens.length && !screens.includes(screen)) setScreen(screens[0]);
  }, [screens, screen]);

  const val = (name: string) => (name in draft ? draft[name] : params[name]?.value);
  const type = val("OSD_TYPE") ?? 0;
  // Items this OSD type never draws (MSP-only ones) stay out of the editor.
  const items = useMemo(() => drawnBy(screenItems(params, screen, draft), type), [params, screen, draft, type]);
  const grid = screenGrid({ ...params, OSD_TYPE: { value: type }, [`OSD${screen}_TXT_RES`]: { value: val(`OSD${screen}_TXT_RES`) ?? 0 } }, screen, ntsc);
  const clash = useMemo(() => overlaps(items), [items]);
  const writes = pendingWrites(params, draft);

  const edit = (d: Draft, merge = false) => {
    // Drags send many moves: keep one undo step per drag (merge).
    if (!merge) setHistory((h) => [...h.slice(-49), draft]);
    setDraft((cur) => ({ ...cur, ...d }));
  };
  const undo = () => {
    const prev = history[history.length - 1];
    if (!prev) return;
    setHistory((h) => h.slice(0, -1));
    setDraft(prev);
  };
  const [dragKey, setDragKey] = useState<string | null>(null);
  const onMove = (it: OsdItem, x: number, y: number) => {
    edit(moveItem(it, x, y, grid), dragKey === it.key);
    setDragKey(it.key);
  };
  const select = (k: string | null) => {
    setSelected(k);
    setDragKey(null);
  };
  const toggle = (it: OsdItem) => {
    edit({ [`${it.prefix}_EN`]: it.en ? 0 : 1 });
    setSelected(it.en ? null : it.key);
    setDragKey(null);
  };
  const write = async () => {
    setBusy(true);
    const ok = await run(core.setParams(writes), "osd.written", { count: writes.length });
    setBusy(false);
    if (ok !== undefined) {
      setDraft({});
      setHistory([]);
    }
  };

  const name = (k: string) => (k.startsWith("PARAM") ? t("osd.paramSlot", { n: k.slice(5) }) : t(`osd.items.${k}`, { defaultValue: k }));
  const q = query.trim().toLowerCase();
  const listed = items.filter((i) => !q || name(i.key).toLowerCase().includes(q) || i.key.toLowerCase().includes(q));
  const shown = items.filter((i) => i.en).length;
  const screenOn = (val(`OSD${screen}_ENABLE`) ?? 0) !== 0;
  const isListed = screenListed(params, screen);
  // Written, and only a reboot is missing.
  const rebootLists = !isListed && screenOn && (params[`OSD${screen}_ENABLE`]?.value ?? 0) !== 0;
  const hd = type === MSP_DISPLAYPORT && grid.cols > 30;

  const select_ = (pname: string, opts: { v: number; label: string }[], extra?: React.ReactNode) =>
    params[pname] === undefined ? null : (
      <label className="flex items-center gap-1.5 text-[12px] text-muted" title={pname}>
        {extra}
        <select className="input pe-6 h-6" value={enumOption(opts, val(pname) ?? NaN)?.v ?? val(pname)} onChange={(e) => edit({ [pname]: Number(e.target.value) })}>
          {!enumOption(opts, val(pname) ?? NaN) && <option value={val(pname)}>{val(pname)}</option>}
          {opts.map((o) => (
            <option key={o.v} value={o.v}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
  const number_ = (pname: string, label: string, min: number, max: number, step = 1) =>
    params[pname] === undefined ? null : (
      <label key={pname} className="flex items-center justify-between gap-2 text-[12px]" title={pname}>
        <span className="text-muted">{label}</span>
        <NumberInput
          className="input h-6 w-[78px] text-end num"
          min={min}
          max={max}
          step={step}
          // Stored as a 32-bit float: 3.6 comes back as 3.5999999046325684.
          value={+val(pname)!.toFixed(4)}
          onChange={(v) => edit({ [pname]: v })}
        />
      </label>
    );

  return (
    <div className="flex flex-col gap-2 px-3 pt-2 pb-6 h-full min-h-0">
      <div className="flex items-baseline gap-3">
        <h4 className="text-[11px] font-semibold tracking-wider uppercase text-muted">{t("setup.pages.osd")}</h4>
        <span className="text-[12px] text-muted truncate">{t("osd.lead")}</span>
      </div>

      <RebootNotice />
      {reading && <ParamsFetching what={t("setup.pages.osd")} />}

      <div className={`flex gap-3 min-h-0 ${reading ? "opacity-40 pointer-events-none" : ""}`} inert={reading}>
        <div className="flex-1 min-w-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="seg" role="tablist">
              {screens.map((n) => (
                <button
                  key={n}
                  role="tab"
                  data-on={n === screen}
                  aria-selected={n === screen}
                  className={(val(`OSD${n}_ENABLE`) ?? 0) === 0 && n !== screen ? "opacity-60" : ""}
                  onClick={() => {
                    setScreen(n);
                    select(null);
                  }}
                >
                  {isParamScreen(n) ? t("osd.paramScreen", { n: n - 4 }) : n === screens[0] ? t("osd.screen", { n }) : n}
                </button>
              ))}
            </div>
            <span className="flex-1" />
            {type === MAX7456 && (
              <div className="seg">
                <button data-on={!ntsc} onClick={() => setNtsc(false)}>
                  PAL 30×16
                </button>
                <button data-on={ntsc} onClick={() => setNtsc(true)}>
                  NTSC 30×13
                </button>
              </div>
            )}
            {type === MSP_DISPLAYPORT && !isParamScreen(screen) && params[`OSD${screen}_TXT_RES`] !== undefined && (
              <div className="seg" title={`OSD${screen}_TXT_RES`}>
                {["30×16", "50×18", "60×22"].map((l, i) => (
                  <button key={l} data-on={(val(`OSD${screen}_TXT_RES`) ?? 0) === i} onClick={() => edit({ [`OSD${screen}_TXT_RES`]: i })}>
                    {i === 0 ? `SD ${l}` : `HD ${l}`}
                  </button>
                ))}
              </div>
            )}
            <button className={`btn h-6 ${showGrid ? "text-primary" : ""}`} onClick={() => setShowGrid((g) => !g)} aria-pressed={showGrid}>
              <Grid3x3 size={13} /> {t("osd.grid")}
            </button>
            <button className="btn h-6" disabled={history.length === 0} onClick={undo}>
              <Undo2 size={13} /> {t("osd.undo")}
            </button>
          </div>

          <div className="relative">
            <OsdCanvas
              items={items}
              grid={grid}
              selected={selected}
              onSelect={select}
              onMove={onMove}
              onHide={toggle}
              showGrid={showGrid}
              clash={clash}
              wide={hd}
              nameOf={name}
            />
            {(!screenOn || !isListed) && (
              <div className="absolute inset-0 flex flex-col gap-2 items-center justify-center bg-black/45 rounded-md text-center px-6">
                {!screenOn && (
                  <button className="btn btn-primary" onClick={() => edit({ [`OSD${screen}_ENABLE`]: 1 })}>
                    {t("osd.enableScreen", { n: screen })}
                  </button>
                )}
                {!isListed && <p className="text-[12px] text-white/90 max-w-[360px]">{t("osd.noItemsYet")}</p>}
                {rebootLists && (
                  <ConfirmButton className="btn btn-primary" disabled={armed || busy} confirmText={t("osd.rebootConfirm")} onConfirm={() => run(core.reboot(), "actions.rebooting")}>
                    {t("osd.reboot")}
                  </ConfirmButton>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {select_(
              "OSD_CHAN",
              CHANNELS.map((c) => ({ v: c, label: c === 0 ? t("osd.noSwitch") : t("osd.rc", { n: c }) })),
              <span>{t("osd.switchWith")}</span>,
            )}
            {select_(
              "OSD_UNITS",
              UNITS.map((u) => ({ v: u, label: t(`osd.units.${u}`) })),
              <span>{t("osd.unitsLabel")}</span>,
            )}
            {type === MSP_DISPLAYPORT && !isParamScreen(screen)
              ? params[`OSD${screen}_FONT`] !== undefined && (
                  <label className="flex items-center gap-1.5 text-[12px] text-muted" title={`OSD${screen}_FONT`}>
                    {t("osd.font")}
                    <NumberInput
                      whole
                      min={0}
                      max={21}
                      className="input h-6 w-[52px] text-end num"
                      value={val(`OSD${screen}_FONT`)}
                      onChange={(v) => edit({ [`OSD${screen}_FONT`]: v })}
                    />
                  </label>
                )
              : params.OSD_FONT !== undefined && (
                  <label className="flex items-center gap-1.5 text-[12px] text-muted" title="OSD_FONT">
                    {t("osd.font")}
                    <select className="input pe-6 h-6" value={val("OSD_FONT")} onChange={(e) => edit({ OSD_FONT: Number(e.target.value) })}>
                      {[0, 1, 2, 3, 4].map((f) => (
                        <option key={f} value={f}>
                          {t(`osd.fonts.${f}`, { defaultValue: String(f) })}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
            <span className="flex-1" />
            <button className={`btn h-6 ${options ? "text-primary" : ""}`} onClick={() => setOptions((o) => !o)} aria-expanded={options}>
              <Settings2 size={13} /> {t("osd.options")}
            </button>
            <button
              className="btn h-6"
              disabled={writes.length === 0 || busy}
              onClick={() => {
                setDraft({});
                setHistory([]);
              }}
            >
              {t("osd.discard")}
            </button>
            <button className="btn btn-primary h-6" disabled={writes.length === 0 || busy || armed} title={armed ? t("osd.armed") : undefined} onClick={() => void write()}>
              {writes.length ? t("osd.writeN", { count: writes.length }) : t("osd.write")}
            </button>
          </div>
          {clash.size > 0 && (
            <p className="text-[11px] text-warn truncate" title={[...clash].map(name).join(", ")}>
              {t("osd.overlap", { count: clash.size, items: [...clash].map(name).join(", ") })}
            </p>
          )}
          {draft.OSD_FONT !== undefined && draft.OSD_FONT !== params.OSD_FONT?.value && <p className="text-[11px] text-dim">{t("osd.fontReboot")}</p>}

          {options && (
            <div className="rounded-lg border border-line bg-panel p-3 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-x-6 gap-y-2">
              <div className="flex flex-col gap-2">
                <div className="text-[10px] uppercase tracking-wider text-dim">{t("osd.thisScreen", { n: screen })}</div>
                <label className="flex items-center justify-between gap-2 text-[12px]" title={`OSD${screen}_ENABLE`}>
                  <span className="text-muted">{t("osd.screenOn")}</span>
                  <input type="checkbox" checked={screenOn} onChange={() => edit({ [`OSD${screen}_ENABLE`]: screenOn ? 0 : 1 })} />
                </label>
                {(val("OSD_SW_METHOD") ?? 0) === 1 && (
                  <>
                    {number_(`OSD${screen}_CHAN_MIN`, t("osd.chanMin"), 900, 2100, 10)}
                    {number_(`OSD${screen}_CHAN_MAX`, t("osd.chanMax"), 900, 2100, 10)}
                  </>
                )}
                <label className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="text-muted">{t("osd.copyTo")}</span>
                  <select
                    className="input pe-6 h-6"
                    value=""
                    onChange={(e) => {
                      const to = Number(e.target.value) as ScreenNo;
                      if (to) edit(copyLayout(params, screen, to, draft));
                    }}
                  >
                    <option value="">…</option>
                    {screens
                      .filter((n) => n !== screen && isParamScreen(n) === isParamScreen(screen))
                      .map((n) => (
                        <option key={n} value={n} disabled={!screenListed(params, n)} title={screenListed(params, n) ? undefined : t("osd.noItemsYet")}>
                          {isParamScreen(n) ? t("osd.paramScreen", { n: n - 4 }) : t("osd.screen", { n })}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="flex flex-col gap-2">
                <div className="text-[10px] uppercase tracking-wider text-dim">{t("osd.switching")}</div>
                {select_(
                  "OSD_SW_METHOD",
                  SWITCH_METHODS.map((m) => ({ v: m, label: t(`osd.swMethod.${m}`) })),
                )}
                {(["OSD_ARM_SCR", "OSD_DSARM_SCR", "OSD_FS_SCR"] as const).map((p) =>
                  params[p] === undefined ? null : (
                    <label key={p} className="flex items-center justify-between gap-2 text-[12px]" title={p}>
                      <span className="text-muted">{t(`osd.auto.${p}`)}</span>
                      <select className="input pe-6 h-6" value={val(p)} onChange={(e) => edit({ [p]: Number(e.target.value) })}>
                        {[0, 1, 2, 3, 4].map((n) => (
                          <option key={n} value={n}>
                            {n === 0 ? t("osd.noChange") : t("osd.screen", { n })}
                          </option>
                        ))}
                      </select>
                    </label>
                  ),
                )}
                {number_("OSD_MSG_TIME", t("osd.msgTime"), 1, 20)}
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="text-[10px] uppercase tracking-wider text-dim">{t("osd.display")}</div>
                {params.OSD_OPTIONS !== undefined &&
                  OPTION_BITS.map((b) => {
                    const v = val("OSD_OPTIONS") ?? 0;
                    const on = (v & (1 << b)) !== 0;
                    return (
                      <label key={b} className="flex items-center gap-2 text-[12px]" title="OSD_OPTIONS">
                        <input type="checkbox" checked={on} onChange={() => edit({ OSD_OPTIONS: on ? v & ~(1 << b) : v | (1 << b) })} />
                        <span>{t(`osd.option.${b}`)}</span>
                      </label>
                    );
                  })}
              </div>
              <div className="flex flex-col gap-2">
                <div className="text-[10px] uppercase tracking-wider text-dim">{t("osd.warnings")}</div>
                {WARNINGS.map((w) => number_(w, t(`osd.warn.${w}`), -128, 3000, w.includes("VOLT") || w.includes("CELL") ? 0.1 : 1))}
              </div>
            </div>
          )}
        </div>

        <aside className="w-[260px] shrink-0 rounded-lg border border-line bg-panel flex flex-col min-h-0 max-h-[calc(100vh-120px)]">
          <div className="p-2 border-b border-line">
            <label className="flex items-center gap-1.5 input h-7">
              <Search size={13} className="text-dim" />
              <input className="bg-transparent outline-none flex-1 text-[12px]" placeholder={t("osd.find")} value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <div className="mt-1.5 text-[11px] text-dim">{t("osd.counts", { shown, hidden: items.length - shown })}</div>
          </div>
          <div className="overflow-y-auto flex-1 py-1">
            {GROUP_ORDER.map((g) => {
              const list = listed.filter((i) => i.group === g);
              if (!list.length) return null;
              return (
                <div key={g}>
                  <div className="px-2.5 pt-2 pb-0.5 text-[10px] uppercase tracking-wider text-dim">{t(`osd.groups.${g}`)}</div>
                  {list.map((it) => (
                    <div
                      key={it.key}
                      className={`flex items-center gap-2 px-2.5 py-1 text-[12px] cursor-pointer ${selected === it.key ? "bg-primary-soft" : "hover:bg-raised"}`}
                      onClick={() => it.en && select(it.key)}
                      title={it.prefix}
                    >
                      <button
                        role="switch"
                        aria-checked={it.en}
                        aria-label={name(it.key)}
                        className={`relative w-[24px] h-[13px] rounded-full border shrink-0 ${it.en ? "bg-primary border-primary" : "bg-raised border-line"}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggle(it);
                        }}
                      >
                        <i className={`absolute top-[1.5px] w-[8px] h-[8px] rounded-full ${it.en ? "start-[12px] bg-white" : "start-[2px] bg-dim"}`} />
                      </button>
                      <span className={`flex-1 truncate ${it.en ? "" : "text-dim"} ${clash.has(it.key) ? "text-warn" : ""}`}>{name(it.key)}</span>
                      {it.en && (
                        <span className="num font-mono text-[10.5px] text-dim">
                          {it.x},{it.y}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
          <div className="px-2.5 py-1.5 border-t border-line text-[10.5px] text-dim">{t("osd.keys")}</div>
        </aside>
      </div>
    </div>
  );
}
