// Saved fleets in the Connections drawer: save the drones connected now under a
// name, open them all again later, and move them between computers as a file.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Download, FileDown, FolderOpen, Save, Trash2, Upload, X } from "lucide-react";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { UAVLINK_PREFIX, useDefaultBrand, droneName, uavlinkId } from "../lib/uavlink";
import { linkNamesFor } from "../lib/linkNames";
import {
  baseName,
  cleanLinks,
  defaultFleetName,
  deleteFleet,
  dronesFor,
  exportFleet,
  fleetChanges,
  fleetNamed,
  importFleet,
  openFleet,
  saveFleet,
  useSavedFleets,
  writeFleetFile,
  type SavedFleet,
} from "../lib/savedFleets";

/** "Fleet" summary for the folded section: "2 saved". */
export function useSavedFleetsSummary(): string {
  const { t } = useTranslation();
  const n = useSavedFleets((s) => s.fleets.length);
  return n ? t("fleets.summary", { count: n }) : t("fleets.summaryNone");
}

/** The links open now, main first. */
function useOpenLinks(): string[] {
  const links = useFleet((f) => f.links);
  const url = useApp((s) => s.linkUrl);
  return links.length ? links : url ? [url] : [];
}

/** A link in a few words: the drone's name, "UDP 14550", "COM5". */
function shortLabel(url: string): string {
  if (url.startsWith(UAVLINK_PREFIX)) return droneName(uavlinkId(url));
  const m = url.match(/^(\w+):(.*):(\d+)$/);
  if (!m) return url;
  if (m[1] === "serial") return m[2];
  if (m[1].startsWith("tcp")) return `TCP ${m[2]}:${m[3]}`;
  return `UDP ${m[3]}`;
}

/** Where the save form writes: a new fleet, or one already saved (by id). */
const NEW = "";

/**
 * Icon button next to "Add drone": save the drones connected now as a fleet.
 * The form starts on the fleet that is open now ("Update DF Fleet"), can pick
 * any other saved fleet to overwrite, or a file through "Save to file…".
 * Overwriting asks once, showing what changes.
 */
export function SaveFleetButton() {
  const { t } = useTranslation();
  const links = useOpenLinks();
  const fleets = useSavedFleets((s) => s.fleets);
  const loadedId = useSavedFleets((s) => s.loadedId);
  const brand = useDefaultBrand();
  const [form, setForm] = useState<{ target: string; name: string } | null>(null);
  const [confirm, setConfirm] = useState(false);
  if (form === null) {
    const loaded = fleets.find((f) => f.id === loadedId);
    return (
      <button
        className="btn h-7 w-7 p-0 shrink-0"
        title={loaded ? t("fleets.saveHelpLoaded", { name: loaded.name }) : t("fleets.saveHelp")}
        aria-label={t("fleets.save")}
        disabled={!links.length}
        onClick={() => {
          setConfirm(false);
          setForm(loaded ? { target: loaded.id, name: loaded.name } : { target: NEW, name: defaultFleetName(fleets) });
        }}
      >
        <Save size={13} />
      </button>
    );
  }
  const close = () => {
    setForm(null);
    setConfirm(false);
  };
  const picked = fleets.find((f) => f.id === form.target);
  // The fleet this overwrites: the one picked, or a new name that one already has.
  const over = picked ?? fleetNamed(form.name, fleets);
  // Renaming the picked fleet to another saved fleet's name replaces that one too.
  const clash = picked ? fleetNamed(form.name, fleets, picked.id) : undefined;
  const change = over ? fleetChanges(over, links) : null;
  const changeText = change ? describeChange(over!, change, t) : "";
  const save = async () => {
    if (!form.name.trim()) return;
    if (over && !confirm) {
      setConfirm(true);
      return;
    }
    const f = saveFleet(form.name, links, { id: picked?.id });
    if (!f) return;
    close();
    const toast = useApp.getState().toast;
    if (f.file && (await writeFleetFile(f))) toast("ok", t("fleets.updatedWithFile", { name: f.name, count: f.links.length, file: baseName(f.file) }));
    else toast("ok", t(over ? "fleets.updated" : "fleets.saved", { name: f.name, count: f.links.length }));
  };
  const toFile = async () => {
    const name = form.name.trim() || picked?.name || defaultFleetName(fleets);
    const cleaned = cleanLinks(links);
    const draft = { name, links: cleaned, drones: dronesFor(cleaned), names: linkNamesFor(cleaned), id: picked?.id, file: picked?.file };
    if (await exportFleet(draft)) close();
  };
  return (
    <div className="basis-full order-last rounded border border-line bg-panel/60 p-2 space-y-1.5" data-save-fleet>
      <label className="flex items-center gap-1.5 text-[11px] text-dim">
        <span className="shrink-0 w-10">{t("fleets.saveInto")}</span>
        <select
          className="input h-7 flex-1 min-w-0 px-1 text-xs"
          value={form.target}
          aria-label={t("fleets.saveInto")}
          data-save-target
          onChange={(e) => {
            const f = fleets.find((x) => x.id === e.target.value);
            setConfirm(false);
            setForm({ target: e.target.value, name: f ? f.name : defaultFleetName(fleets) });
          }}
        >
          <option value={NEW}>{t("fleets.newFleet")}</option>
          {fleets.map((f) => (
            <option key={f.id} value={f.id}>
              {f.id === loadedId ? t("fleets.optionLoaded", { name: f.name }) : f.name}
            </option>
          ))}
        </select>
      </label>
      <div className="flex items-center gap-1.5">
        <span className="shrink-0 w-10 text-[11px] text-dim">{t("fleets.nameShort")}</span>
        <input
          className="input flex-1 min-w-0 h-7"
          autoFocus={!picked}
          value={form.name}
          maxLength={60}
          placeholder={t("fleets.namePlaceholder")}
          aria-label={t("fleets.name")}
          onChange={(e) => {
            setConfirm(false);
            setForm({ ...form, name: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
            if (e.key === "Escape") close();
          }}
        />
      </div>
      {confirm && over ? (
        <div className="rounded border border-warn/50 bg-warn/10 px-2 py-1.5 text-[11px]" role="alert" data-save-confirm>
          <p>
            {t("fleets.confirmOverwrite", { name: over.name })} {changeText}
            {clash && clash.id !== over.id ? ` ${t("fleets.confirmAlsoReplaces", { name: clash.name })}` : ""}
            {over.file ? ` ${t("fleets.confirmFile", { file: baseName(over.file) })}` : ""}
          </p>
          <div className="mt-1.5 flex gap-1.5">
            <button className="btn btn-primary h-6 px-2 text-[11px]" autoFocus onClick={() => void save()}>
              {t("fleets.overwrite")}
            </button>
            <button className="btn btn-ghost h-6 px-2 text-[11px]" onClick={() => setConfirm(false)}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <button className="btn btn-primary h-7 whitespace-nowrap" title={over ? t("fleets.updateHelp", { name: over.name }) : undefined} disabled={!form.name.trim()} onClick={() => void save()}>
            {over ? t("fleets.update") : t("fleets.saveShort")}
          </button>
          <button className="btn h-7 gap-1 text-[11px] whitespace-nowrap" title={picked?.file ? t("fleets.toFileHelpKnown", { file: baseName(picked.file) }) : t("fleets.toFileHelp")} onClick={() => void toFile()}>
            <FileDown size={12} />
            {t("fleets.toFile")}
          </button>
          <span className="flex-1" />
          <button className="btn btn-ghost h-7 w-7 p-0" title={t("common.close")} onClick={close}>
            <X size={12} />
          </button>
        </div>
      )}
      <p className="text-[10.5px] text-dim">
        {over && !confirm ? `${changeText} ` : ""}
        {t("fleets.saveNote", { count: links.length, brand })}
      </p>
    </div>
  );
}

/** "3 links now 4: adds DF4." */
function describeChange(over: SavedFleet, c: { added: string[]; removed: string[] }, t: TFunction): string {
  const now = over.links.length + c.added.length - c.removed.length;
  const parts: string[] = [];
  if (c.added.length) parts.push(t("fleets.changeAdds", { list: c.added.map(shortLabel).join(", ") }));
  if (c.removed.length) parts.push(t("fleets.changeRemoves", { list: c.removed.map(shortLabel).join(", ") }));
  if (!parts.length) return t("fleets.changeNone", { count: now });
  return t("fleets.changeCount", { from: over.links.length, count: now, what: parts.join("; ") });
}

function FleetRow({ f }: { f: SavedFleet }) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const names = f.links.map(shortLabel).join(", ");
  const loaded = useSavedFleets((s) => s.loadedId === f.id);
  return (
    <li className="group flex items-center gap-2 px-3 py-1.5 hover:bg-raised/50" data-fleet={f.name}>
      <div className="flex-1 min-w-0">
        <b className="flex items-center gap-1.5 text-sm min-w-0">
          <span className="truncate">{f.name}</span>
          {loaded && (
            <span className="shrink-0 rounded bg-primary/15 px-1 text-[9.5px] font-medium uppercase tracking-wide text-primary" title={t("fleets.openNowHelp")}>
              {t("fleets.openNow")}
            </span>
          )}
        </b>
        <span className="block text-[10.5px] text-dim truncate" title={names}>
          {t("fleets.linkCount", { count: f.links.length })} · {names}
        </span>
      </div>
      {confirm ? (
        <>
          <button className="btn btn-danger h-6 px-2 text-[11px]" onClick={() => deleteFleet(f.id)}>
            {t("fleets.delete")}
          </button>
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.cancel")} onClick={() => setConfirm(false)}>
            <X size={12} />
          </button>
        </>
      ) : (
        <>
          <button className="btn btn-ghost h-6 w-6 p-0 opacity-60 group-hover:opacity-100" title={t("fleets.export")} onClick={() => void exportFleet(f)}>
            <Download size={12} />
          </button>
          <button className="btn btn-ghost h-6 w-6 p-0 opacity-60 group-hover:opacity-100" title={t("fleets.delete")} onClick={() => setConfirm(true)}>
            <Trash2 size={12} />
          </button>
          <button className="btn h-6 px-2 gap-1 text-[11px]" title={t("fleets.openHelp")} onClick={() => void openFleet(f)}>
            <FolderOpen size={12} />
            {t("fleets.open")}
          </button>
        </>
      )}
    </li>
  );
}

/** The saved fleets, with Open / Export / Delete each, and Import from a file. */
export function SavedFleetsSection() {
  const { t } = useTranslation();
  const fleets = useSavedFleets((s) => s.fleets);
  return (
    <div data-saved-fleets>
      {fleets.length ? (
        <ul className="py-0.5">
          {fleets.map((f) => (
            <FleetRow key={f.id} f={f} />
          ))}
        </ul>
      ) : (
        <p className="px-3 py-1 text-[10.5px] text-dim">{t("fleets.empty")}</p>
      )}
      <div className="px-3 pt-1">
        <button className="btn btn-ghost h-7 gap-1.5 text-[11px]" title={t("fleets.importHelp")} onClick={() => void importFleet()}>
          <Upload size={12} />
          {t("fleets.import")}
        </button>
      </div>
    </div>
  );
}
