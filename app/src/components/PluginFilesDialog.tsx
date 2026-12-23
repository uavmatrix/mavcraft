// The file changes a plugin proposed for the drone: every file with its
// contents, what it replaces, and the one button that makes the changes.
// Nothing is written before that press. Logic in lib/pluginFiles.ts.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, CircleAlert, CircleCheck, FilePen, FilePlus, FileX, FolderPlus, TextCursorInput, TriangleAlert, X } from "lucide-react";
import { applyFiles, closeFiles, hasScripts, pathOfChange, textOf, useFileOutcomes } from "../lib/pluginFiles";
import type { Proposal, ProposedFile } from "../lib/pluginProposals";
import { vehicleKey } from "../lib/ai/context";
import { useApp } from "../lib/store";
import { useFleet, vehicleName } from "../lib/fleet";
import { fmtBytes, frac, tools, useTools } from "../lib/tools";
import { Bar } from "../views/tools/common";

const ICON = { write: FilePlus, delete: FileX, mkdir: FolderPlus, rename: TextCursorInput } as const;

function Row({ f }: { f: ProposedFile }) {
  const { t } = useTranslation();
  const c = f.change;
  const [open, setOpen] = useState(false);
  const Icon = c.op === "write" && f.replaces !== null ? FilePen : ICON[c.op];
  const danger = c.op === "delete" || (c.op === "write" && f.replaces !== null);
  const what =
    c.op === "write"
      ? f.replaces === null
        ? t("plugins.files.new")
        : t("plugins.files.replace", { size: fmtBytes(f.replaces) })
      : c.op === "delete"
        ? t("plugins.files.delete", { size: fmtBytes(f.replaces ?? 0) })
        : c.op === "rename"
          ? t("plugins.files.rename", { to: c.to })
          : t("plugins.files.mkdir");
  const head = (
    <>
      <Icon size={14} className={`shrink-0 ${danger ? "text-warn" : "text-muted"}`} aria-hidden />
      <span className="min-w-0 flex-1 text-start">
        <span className="block num truncate" dir="ltr" title={pathOfChange(c)}>
          {pathOfChange(c)}
        </span>
        <span className={`block text-[11px] truncate ${danger ? "text-warn" : "text-dim"}`} title={what}>
          {what}
        </span>
      </span>
      {c.op === "write" && <span className="num text-[11px] text-dim shrink-0">{fmtBytes(c.data.length)}</span>}
    </>
  );
  if (c.op !== "write") return <div className="flex items-center gap-2 px-2.5 py-1.5 border-t border-line first:border-t-0">{head}</div>;
  const text = open ? textOf(new Uint8Array(c.data)) : null;
  return (
    <div className="border-t border-line first:border-t-0">
      <button className="flex items-center gap-2 px-2.5 py-1.5 w-full hover:bg-raised" aria-expanded={open} onClick={() => setOpen(!open)}>
        {head}
        <ChevronRight size={13} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : "rtl:rotate-180"}`} aria-hidden />
      </button>
      {open &&
        (text ? (
          <pre className="num text-[11px] leading-snug px-2.5 py-2 bg-bg border-t border-line max-h-64 overflow-auto whitespace-pre" dir="ltr" tabIndex={0} data-file-text>
            {text}
          </pre>
        ) : (
          <p className="px-2.5 py-2 text-[11px] text-dim bg-bg border-t border-line">{t(c.data.length ? "plugins.files.notText" : "plugins.files.empty")}</p>
        ))}
    </div>
  );
}

export function PluginFilesDialog({ p }: { p: Proposal }) {
  const { t } = useTranslation();
  const o = useFileOutcomes((s) => s.of[p.id]);
  const armed = useApp((s) => !!s.t?.armed);
  const same = useApp((s) => vehicleKey(s) === p.vehicle);
  const ftp = useTools((s) => s.ftp);
  const sysid = Number(p.vehicle.match(/#(\d+):\d+$/)?.[1] ?? 0);
  useFleet((s) => s.vehicles);
  const name = vehicleName(sysid);
  const close = useRef<HTMLButtonElement>(null);
  const files = p.files ?? [];
  const working = o?.state === "working";
  const over = o?.state === "done" || o?.state === "failed";

  useEffect(() => {
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeFiles(p);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [p]);

  const stop = !same ? t("plugins.proposal.otherVehicle") : armed ? t("plugins.files.armed") : null;
  return (
    <div className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="files-title" className="panel bg-panel shadow-2xl w-full max-w-[560px] max-h-[85vh] flex flex-col text-[12px]" data-plugin-files>
        <div className="flex items-start gap-2 px-4 pt-3.5 pb-2">
          <div className="min-w-0 flex-1">
            <div id="files-title" className="text-[14px] font-semibold truncate">
              {t("plugins.files.title", { name })}
            </div>
            <div className="text-dim truncate">{t("plugins.files.from", { plugin: p.pluginName })}</div>
          </div>
          <button ref={close} className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} aria-label={t("common.close")} disabled={working} onClick={() => closeFiles(p)}>
            <X size={13} />
          </button>
        </div>
        <div className="px-4 pb-3 flex flex-col gap-2.5 min-h-0 overflow-y-auto">
          {p.note && <p className="leading-snug">{p.note}</p>}
          <div className="border border-line rounded-md overflow-hidden shrink-0">
            {files.map((f, i) => (
              <Row key={i} f={f} />
            ))}
          </div>
          {!over && hasScripts(files) && (
            <p className="flex gap-2 text-warn leading-snug">
              <TriangleAlert size={14} className="shrink-0 mt-0.5" aria-hidden />
              {t("plugins.files.scripts")}
            </p>
          )}
          {o?.state === "done" && (
            <p className="flex gap-2 text-ok" role="status">
              <CircleCheck size={14} className="shrink-0 mt-0.5" aria-hidden />
              {t("plugins.files.done")}
            </p>
          )}
          {o?.state === "failed" && (
            <p className="flex gap-2 text-bad leading-snug" role="alert">
              <CircleAlert size={14} className="shrink-0 mt-0.5" aria-hidden />
              <span>
                {t("plugins.files.failed", { count: o.done })} {o.error}
              </span>
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 px-4 py-3 border-t border-line">
          <div className="flex-1 min-w-0 text-muted">
            {working ? <Bar value={ftp ? frac(ftp) : 0} label={ftp ? t("plugins.files.sending", { path: ftp.path }) : t("plugins.files.working")} onCancel={() => void tools.ftpCancel()} /> : !over && stop && <span className="text-warn">{stop}</span>}
          </div>
          {!working && (
            <button className="btn h-7 px-3" onClick={() => closeFiles(p)}>
              {t(over ? "common.close" : "common.cancel")}
            </button>
          )}
          {!working && !over && (
            <button className="btn btn-primary h-7 px-3" disabled={!!stop} onClick={() => void applyFiles(p)} data-files-apply>
              {t("plugins.files.apply")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
