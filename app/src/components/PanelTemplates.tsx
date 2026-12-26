// The saved control panels in the + Gadget menu: every panel ever made is kept
// automatically (lib/panelTemplates.ts) and shown as a picture. Click one to
// add it again; rename, export or delete it; import one from a file.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, Pencil, Trash2, Upload } from "lucide-react";
import { useApp } from "../lib/store";
import { deleteTemplate, exportTemplate, importTemplate, panelFrom, renameTemplate, type PanelTemplate, type templateList } from "../lib/panelTemplates";
import { GadgetPicture } from "./GadgetPicture";
import { GadgetTile } from "./GadgetTile";

const ICON = "h-5 w-5 pointer-coarse:h-8 pointer-coarse:w-8 grid place-items-center rounded-sm text-dim hover:text-fg hover:bg-line shrink-0 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-dim";

/** Tiles for `list`; with `header`, under their own heading in a grid of class `grid`. */
export function PanelTemplateTiles({ list, onOpen, header = false, grid = "" }: { list: ReturnType<typeof templateList>; onOpen: (t: PanelTemplate) => void; header?: boolean; grid?: string }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const tiles = list.map((tpl) => (
    <GadgetTile
      key={tpl.id}
      name={tpl.name}
      hint={tpl.open ? t("gadget.btn.tpl.isOpen") : t("gadget.btn.tpl.open")}
      tag={tpl.open ? t("gadget.btn.tpl.isOpen") : undefined}
      disabled={tpl.open}
      onAdd={() => onOpen(tpl)}
      picture={<GadgetPicture cfg={{ kind: "buttons", ...panelFrom(tpl) }} example={false} max={0.95} />}
      caption={
        editing?.id === tpl.id ? (
          <form
            className="flex-1 min-w-0 flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              renameTemplate(tpl.id, editing.name);
              setEditing(null);
            }}
          >
            <input
              className="input h-6 flex-1 text-xs"
              autoFocus
              maxLength={60}
              aria-label={t("gadget.rename")}
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
            <button className={ICON} title={t("common.save")}>
              <Check size={12} />
            </button>
          </form>
        ) : undefined
      }
      actions={
        <>
          <button type="button" className={ICON} title={t("gadget.rename")} onClick={() => setEditing({ id: tpl.id, name: tpl.name })}>
            <Pencil size={11} />
          </button>
          <button type="button" className={ICON} title={t("gadget.export")} onClick={() => void exportTemplate(tpl.id)}>
            <Download size={11} />
          </button>
          <button type="button" className={`${ICON} hover:text-bad!`} title={tpl.open ? t("gadget.btn.tpl.closeFirst") : t("gadget.deleteCockpit")} disabled={tpl.open} onClick={() => deleteTemplate(tpl.id)}>
            <Trash2 size={11} />
          </button>
        </>
      }
    />
  ));
  if (!header) return <>{tiles}</>;
  return (
    <>
      <div className="pb-1.5 flex items-center text-[10px] font-semibold uppercase tracking-wider text-dim">
        {t("gadget.btn.tpl.title")}
        <button
          type="button"
          className="ms-auto normal-case tracking-normal font-normal text-[11px] inline-flex items-center gap-1 hover:text-fg"
          title={t("gadget.btn.tpl.importHelp")}
          onClick={() =>
            void importTemplate()
              .then((name) => name && toast("ok", t("gadget.btn.tpl.imported", { name })))
              .catch((e) => toast("error", String(e?.message ?? e)))
          }
        >
          <Upload size={11} /> {t("gadget.import")}
        </button>
      </div>
      {list.length === 0 ? <p className="text-[11.5px] text-dim">{t("gadget.btn.tpl.none")}</p> : <div className={grid}>{tiles}</div>}
    </>
  );
}
