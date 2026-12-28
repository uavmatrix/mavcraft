// Saved cockpits (gadget boards): open, rename, delete, export, import, and
// the board window's own name and Save bar.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, LayoutDashboard, Pencil, Save, Trash2, Upload } from "lucide-react";
import { useApp } from "../lib/store";
import { BOARD, deleteCockpit, exportCockpit, importCockpit, openCockpitAnywhere, renameCockpit, saveCockpit } from "../lib/gadgetBoard";

/** The "Cockpits" section of the + Gadget menu. */
export function CockpitList({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const cockpits = useApp((s) => s.settings.cockpits);
  const active = useApp((s) => s.settings.activeCockpit);
  const toast = useApp((s) => s.toast);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const icon = "h-5 w-5 grid place-items-center rounded-sm text-dim hover:text-fg hover:bg-line shrink-0";
  return (
    <>
      <div className="pt-1.5 pb-1 flex items-center text-[10px] font-semibold uppercase tracking-wider text-dim">
        {t("gadget.cockpits")}
        <button
          className="ms-auto normal-case tracking-normal font-normal text-[11px] inline-flex items-center gap-1 hover:text-fg"
          title={t("gadget.importCockpit")}
          onClick={() =>
            void importCockpit()
              .then((name) => name && toast("ok", t("gadget.cockpitImported", { name })))
              .catch((e) => toast("error", String(e?.message ?? e)))
          }
        >
          <Upload size={11} /> {t("gadget.import")}
        </button>
      </div>
      {cockpits.length === 0 && <p className="pb-1 text-[11.5px] text-dim">{t(BOARD ? "gadget.noCockpitsBoard" : "gadget.noCockpits")}</p>}
      {cockpits.map((c) =>
        editing?.id === c.id ? (
          <form
            key={c.id}
            className="flex items-center gap-1 h-7"
            onSubmit={(e) => {
              e.preventDefault();
              renameCockpit(c.id, editing.name);
              setEditing(null);
            }}
          >
            <input className="input h-6 flex-1 text-xs" autoFocus value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            <button className={icon} title={t("common.save")}>
              <Check size={12} />
            </button>
          </form>
        ) : (
          <div key={c.id} className="group/row flex items-center gap-1 px-1.5 -mx-1.5 rounded h-7 hover:bg-raised">
            <button
              className="flex-1 flex items-center gap-2 text-start min-w-0"
              title={t("gadget.openCockpit")}
              onClick={() => {
                void openCockpitAnywhere(c.id);
                onDone();
              }}
            >
              <LayoutDashboard size={12} className={c.id === active ? "text-primary shrink-0" : "text-muted shrink-0"} />
              <span className="truncate">{c.name}</span>
              <span className="text-[10px] text-dim shrink-0">{c.gadgets.length}</span>
            </button>
            <span className="flex opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
              <button className={icon} title={t("gadget.rename")} onClick={() => setEditing({ id: c.id, name: c.name })}>
                <Pencil size={11} />
              </button>
              <button className={icon} title={t("gadget.export")} onClick={() => void exportCockpit(c.id)}>
                <Download size={11} />
              </button>
              <button className={`${icon} hover:text-bad!`} title={t("gadget.deleteCockpit")} onClick={() => deleteCockpit(c.id)}>
                <Trash2 size={11} />
              </button>
            </span>
          </div>
        ),
      )}
    </>
  );
}

/** Board window: cockpit name and Save, in its toolbar. The name gives way first, then the label. */
export function CockpitBar() {
  const { t } = useTranslation();
  const active = useApp((s) => s.settings.cockpits.find((c) => c.id === s.settings.activeCockpit));
  const [name, setName] = useState<string | null>(null);
  const value = name ?? active?.name ?? "";
  return (
    <form
      className="min-w-0 flex items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void saveCockpit(value);
        setName(null);
      }}
    >
      <input
        className="input h-7 w-[150px] min-w-0 shrink text-xs"
        placeholder={t("gadget.cockpitName")}
        value={value}
        onChange={(e) => setName(e.target.value)}
      />
      <button className="btn h-7 px-2 shrink-0" title={t(active ? "gadget.saveCockpit" : "gadget.saveAsCockpit")}>
        <Save size={13} /> <span className="@max-[340px]:hidden">{t("common.save")}</span>
      </button>
    </form>
  );
}
