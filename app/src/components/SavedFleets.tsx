// Saved fleets in the Connections drawer: save the drones connected now under a
// name, open them all again later, and move them between computers as a file.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Download, FolderOpen, Save, Trash2, Upload, X } from "lucide-react";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { UAVLINK_PREFIX, useDefaultBrand, droneName, uavlinkId } from "../lib/uavlink";
import { defaultFleetName, deleteFleet, exportFleet, importFleet, openFleet, saveFleet, useSavedFleets, type SavedFleet } from "../lib/savedFleets";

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

/** Icon button next to "Add drone": save the drones connected now as a fleet. */
export function SaveFleetButton() {
  const { t } = useTranslation();
  const links = useOpenLinks();
  const fleets = useSavedFleets((s) => s.fleets);
  const brand = useDefaultBrand();
  const [name, setName] = useState<string | null>(null);
  if (name === null) {
    return (
      <button className="btn h-7 w-7 p-0 shrink-0" title={t("fleets.saveHelp")} aria-label={t("fleets.save")} disabled={!links.length} onClick={() => setName(defaultFleetName(fleets))}>
        <Save size={13} />
      </button>
    );
  }
  const replaces = fleets.some((f) => f.name.toLowerCase() === name.trim().toLowerCase());
  const save = () => {
    const f = saveFleet(name, links);
    if (!f) return;
    useApp.getState().toast("ok", t("fleets.saved", { name: f.name, count: f.links.length }));
    setName(null);
  };
  return (
    <div className="basis-full order-last rounded border border-line bg-panel/60 p-2" data-save-fleet>
      <div className="flex items-center gap-1.5">
        <input
          className="input flex-1 min-w-0 h-7"
          autoFocus
          value={name}
          maxLength={60}
          placeholder={t("fleets.namePlaceholder")}
          aria-label={t("fleets.name")}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") setName(null);
          }}
        />
        <button className="btn btn-primary h-7" disabled={!name.trim()} onClick={save}>
          {replaces ? t("fleets.replace") : t("fleets.saveShort")}
        </button>
        <button className="btn btn-ghost h-7 w-7 p-0" title={t("common.close")} onClick={() => setName(null)}>
          <X size={12} />
        </button>
      </div>
      <p className="mt-1 text-[10.5px] text-dim">{t("fleets.saveNote", { count: links.length, brand })}</p>
    </div>
  );
}

function FleetRow({ f }: { f: SavedFleet }) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const names = f.links.map(shortLabel).join(", ");
  return (
    <li className="group flex items-center gap-2 px-3 py-1.5 hover:bg-raised/50" data-fleet={f.name}>
      <div className="flex-1 min-w-0">
        <b className="block text-sm truncate">{f.name}</b>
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
