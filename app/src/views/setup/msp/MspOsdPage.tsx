// Setup › OSD for INAV boards: where each item sits in each OSD layout and
// whether it shows, on the shared OSD preview (hardware/OsdCanvas.tsx).
// Positions and visibility come from the board (MSP2_INAV_OSD_LAYOUTS);
// the preview draws a short tag at each item's first cell, because the real
// width of an item depends on what it shows.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Grid3x3, Save, Undo2 } from "lucide-react";
import { core, type MspOsd } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { OSD_SETTINGS, humanize, isVisible, osdGrid, place, posX, posY, tag } from "../../../lib/mspOsd";
import { clampPos, type OsdItem } from "../../../lib/osd";
import { useVehicle } from "../../../lib/store";
import { OsdCanvas } from "../hardware/OsdCanvas";
import { Lead } from "../common";

type Msg = { ok: boolean; text: string } | null;

export function MspOsdPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [layout, setLayout] = useState(0);
  const [board, setBoard] = useState<MspOsd | null>(null);
  // Item index → new position; settings by name.
  const [draft, setDraft] = useState<Record<number, number>>({});
  const [setDraftS, setSettings] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [showGrid, setShowGrid] = useState(true);

  // Only the newest read may land: a slower reply for a layout the user has
  // since left must not replace the one now chosen.
  const req = useRef(0);
  const load = useCallback(async (l: number) => {
    const n = ++req.current;
    try {
      const o = await core.mspOsd(l, OSD_SETTINGS);
      if (n !== req.current) return null;
      setBoard(o);
      setDraft({});
      setSettings({});
      return null;
    } catch (e) {
      return n === req.current ? errorText(e) : null;
    }
  }, []);
  useEffect(() => {
    void load(layout).then((err) => err && setMsg({ ok: false, text: err }));
  }, [load, layout]);

  const name = useCallback((key: string) => t(`setup.msp.osd.item.${key}`, { defaultValue: humanize(key) }), [t]);
  const pos = (i: number) => (i in draft ? draft[i] : (board?.positions[i] ?? 0));
  const items: OsdItem[] = useMemo(
    () =>
      (board?.names ?? []).map((n, i) => {
        const p = i in draft ? draft[i] : board!.positions[i];
        return { key: n, prefix: String(i), en: isVisible(p), x: posX(p), y: posY(p), group: "other", sample: tag(n) };
      }),
    [board, draft],
  );

  if (!board) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.osd.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load(layout).then((err) => setMsg(err ? { ok: false, text: err } : null))}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const setting = (n: string) => setDraftS[n] ?? board.settings.find((s) => s.name === n)?.value ?? null;
  const video = setting("osd_video_system");
  const grid = osdGrid(video);
  const changedItems = Object.entries(draft)
    .map(([i, p]) => [Number(i), p] as [number, number])
    .filter(([i, p]) => board.positions[i] !== p);
  const changedSettings = Object.entries(setDraftS).filter(([n, v]) => board.settings.find((s) => s.name === n)?.value !== v);
  const dirty = changedItems.length > 0 || changedSettings.length > 0 || pending;
  // Until the chosen layout has been read, the shown one is another layout:
  // nothing may be edited or saved into the new one from it.
  const loaded = board.layout === layout;
  const disabled = busy || armed || !loaded;
  const indexOf = (key: string) => board.names.indexOf(key);
  const edit = (i: number, p: number) => {
    setMsg(null);
    setDraft((d) => ({ ...d, [i]: p }));
  };
  const onMove = (it: OsdItem, x: number, y: number) => {
    const i = indexOf(it.key);
    const c = clampPos(x, y, grid);
    edit(i, place(pos(i), c.x, c.y, true));
  };
  const toggle = (it: OsdItem) => {
    const i = indexOf(it.key);
    const p = pos(i);
    // Shown again where it was, kept on this grid.
    const c = clampPos(posX(p), posY(p), grid);
    const show = !isVisible(p);
    edit(i, place(p, c.x, c.y, show));
    // A hidden item stays unselected, so keys on the canvas can't bring it back.
    if (!show) setSelected(null);
  };

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const back = await core.mspApplyOsd({ layout: board.layout, items: changedItems, settings: changedSettings }, OSD_SETTINGS);
      setBoard(back);
      setDraft({});
      setSettings({});
      setPending(false);
      setMsg({ ok: true, text: t("setup.msp.osd.saved") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      await load(board.layout);
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const videoSetting = board.settings.find((s) => s.name === "osd_video_system");
  const unitsSetting = board.settings.find((s) => s.name === "osd_units");
  const q = filter.trim().toLowerCase();
  const list = items.filter((it) => !q || name(it.key).toLowerCase().includes(q) || it.key.toLowerCase().includes(q));
  const shown = items.filter((i) => i.en).length;

  return (
    <div>
      <Lead>{t("setup.msp.osd.lead")}</Lead>
      <div className="px-3 pb-2 flex flex-wrap items-center gap-3 text-[11px] text-dim">
        <label className="flex items-center gap-1.5 text-xs text-fg">
          {t("setup.msp.osd.layout")}
          <select className="input h-6 px-1 text-xs" value={layout} disabled={busy || dirty} title={dirty ? t("setup.msp.osd.saveFirst") : undefined} onChange={(e) => setLayout(Number(e.target.value))}>
            {Array.from({ length: board.layouts }, (_, i) => (
              <option key={i} value={i}>
                {i === 0 ? t("setup.msp.osd.layoutDefault") : t("setup.msp.osd.layoutN", { n: i })}
              </option>
            ))}
          </select>
        </label>
        {videoSetting?.value != null && (
          <label className="flex items-center gap-1.5 text-xs text-fg">
            {t("setup.msp.osd.video")}
            <select className="input h-6 px-1 text-xs" value={video ?? ""} disabled={disabled} onChange={(e) => (setMsg(null), setSettings((s) => ({ ...s, osd_video_system: e.target.value })))}>
              {videoSetting.values.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        )}
        {unitsSetting?.value != null && (
          <label className="flex items-center gap-1.5 text-xs text-fg">
            {t("setup.msp.osd.units")}
            <select className="input h-6 px-1 text-xs" value={setting("osd_units") ?? ""} disabled={disabled} onChange={(e) => (setMsg(null), setSettings((s) => ({ ...s, osd_units: e.target.value })))}>
              {unitsSetting.values.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="num">
          {grid.cols}×{grid.rows}
        </span>
        <span className="flex-1" />
        {armed && <span className="text-warn">{t("setup.msp.rx.armedNoEdit")}</span>}
        <button className={`btn h-7 px-2 ${showGrid ? "text-primary" : ""}`} aria-pressed={showGrid} onClick={() => setShowGrid((g) => !g)}>
          <Grid3x3 size={13} /> {t("osd.grid")}
        </button>
        <button className="btn h-7 px-3" disabled={!dirty || busy} onClick={() => (setMsg(null), setDraft({}), setSettings({}))}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || disabled} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}

      <div className="px-3 flex gap-3 items-start">
        <div className="flex-1 min-w-0">
          <OsdCanvas
            items={items}
            grid={grid}
            selected={selected}
            onSelect={setSelected}
            onMove={disabled ? () => {} : onMove}
            onHide={disabled ? () => {} : toggle}
            showGrid={showGrid}
            clash={new Set()}
            wide={grid.cols > 30}
            nameOf={name}
          />
          <p className="pt-1 text-[10.5px] text-dim">{t("setup.msp.osd.note")}</p>
        </div>
        <div className="w-[260px] shrink-0 flex flex-col gap-1">
          <input className="input h-6 px-1 text-xs" placeholder={t("setup.msp.osd.search")} aria-label={t("setup.msp.osd.search")} value={filter} onChange={(e) => setFilter(e.target.value)} />
          <span className="text-[10.5px] text-dim">{t("setup.msp.osd.shownN", { n: shown, total: items.length })}</span>
          <div className="max-h-[520px] overflow-y-auto flex flex-col">
            {list.map((it) => (
              <label key={it.key} className={`flex items-center gap-2 px-1 py-0.5 text-xs rounded ${selected === it.key ? "bg-raised" : ""}`} onMouseDown={() => it.en && setSelected(it.key)}>
                <input type="checkbox" checked={it.en} disabled={disabled} onChange={() => toggle(it)} aria-label={name(it.key)} />
                <span className="flex-1 truncate" title={it.key}>
                  {name(it.key)}
                </span>
                {it.en && (
                  <span className="num text-dim text-[10.5px]">
                    {it.x},{it.y}
                  </span>
                )}
              </label>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
