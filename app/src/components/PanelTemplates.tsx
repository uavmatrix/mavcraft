// The "Control panels" section of the + Gadget menu: every panel ever made is
// kept here automatically (lib/panelTemplates.ts). Click one to add it again;
// rename, export or delete it on hover; import one from a file.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, LayoutGrid, Pencil, Trash2, Upload } from "lucide-react";
import { useApp } from "../lib/store";
import { deleteTemplate, exportTemplate, importTemplate, renameTemplate, templateList, type PanelTemplate } from "../lib/panelTemplates";

export function PanelTemplateList({ onOpen }: { onOpen: (t: PanelTemplate) => void }) {
  const { t } = useTranslation();
  const templates = useApp((s) => s.settings.panelTemplates);
  const gadgets = useApp((s) => s.settings.gadgets);
  const toast = useApp((s) => s.toast);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const list = templateList(templates, gadgets);
  const icon = "h-5 w-5 grid place-items-center rounded-sm text-dim hover:text-fg hover:bg-line shrink-0 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-dim";
  return (
    <>
      <div className="px-3 pt-1.5 pb-1 flex items-center text-[10px] font-semibold uppercase tracking-wider text-dim">
        {t("gadget.btn.tpl.title")}
        <button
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
      {list.length === 0 && <p className="px-3 pb-1 text-[11.5px] text-dim">{t("gadget.btn.tpl.none")}</p>}
      <div className="max-h-[188px] overflow-y-auto">
        {list.map((tpl) =>
          editing?.id === tpl.id ? (
            <form
              key={tpl.id}
              className="flex items-center gap-1 px-3 h-7"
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
                onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setEditing(null))}
              />
              <button className={icon} title={t("common.save")}>
                <Check size={12} />
              </button>
            </form>
          ) : (
            <div key={tpl.id} className="group/row flex items-center gap-1 ps-3 pe-2 h-7 hover:bg-raised">
              <button
                className="flex-1 flex items-center gap-2 text-start min-w-0 disabled:cursor-default"
                title={tpl.open ? t("gadget.btn.tpl.isOpen") : t("gadget.btn.tpl.open")}
                disabled={tpl.open}
                onClick={() => onOpen(tpl)}
              >
                <LayoutGrid size={12} className={tpl.open ? "text-primary shrink-0" : "text-muted shrink-0"} />
                <span className={`truncate ${tpl.open ? "text-muted" : ""}`}>{tpl.name}</span>
                {tpl.open && <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" aria-label={t("gadget.btn.tpl.isOpen")} />}
                <span className="ms-auto text-[10px] text-dim shrink-0 num">{tpl.buttons.length}</span>
              </button>
              <span className="flex opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
                <button className={icon} title={t("gadget.rename")} onClick={() => setEditing({ id: tpl.id, name: tpl.name })}>
                  <Pencil size={11} />
                </button>
                <button className={icon} title={t("gadget.export")} onClick={() => void exportTemplate(tpl.id)}>
                  <Download size={11} />
                </button>
                <button
                  className={`${icon} hover:text-bad!`}
                  title={tpl.open ? t("gadget.btn.tpl.closeFirst") : t("gadget.deleteCockpit")}
                  disabled={tpl.open}
                  onClick={() => deleteTemplate(tpl.id)}
                >
                  <Trash2 size={11} />
                </button>
              </span>
            </div>
          ),
        )}
      </div>
    </>
  );
}
