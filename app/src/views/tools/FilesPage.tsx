// MAVFTP file browser: browse, download, upload, rename, delete, new folder.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Download, File, Folder, FolderPlus, Pencil, RefreshCw, Trash2, Upload } from "lucide-react";
import { errorText, ftpErrorText, run } from "../../lib/actions";
import { fmtBytes, frac, joinPath, parentPath, tools, useTools, type DirEntry } from "../../lib/tools";
import { Bar, Header, NeedVehicle, useHasVehicle } from "./common";

/** Folders worth one click: ArduPilot's SD card, scripts, logs and virtual files, PX4's SD card. */
const SHORTCUTS: { path: string; key: string }[] = [
  { path: "/", key: "root" },
  { path: "/APM", key: "apm" },
  { path: "/APM/LOGS", key: "logs" },
  { path: "/APM/scripts", key: "scripts" },
  { path: "@SYS", key: "sys" },
  { path: "/fs/microsd", key: "px4sd" },
];

export function FilesPage() {
  // A transfer runs from its button until its command returns (a download
  // still writes the file after its last progress event): no other starts
  // meanwhile, so one transfer's cleanup can't take down another's bar.
  const [busy, setBusy] = useState(false);
  /**
   * Run a download or upload and always take its progress bar down at the
   * end. The core only reports progress: a transfer that fails or is
   * cancelled sends no last event, and an empty file ends at 0 of 0, so the
   * bar (and the disabled buttons) would otherwise stay until a restart.
   */
  const transfer = async <T,>(start: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try {
      return await run(start());
    } finally {
      setBusy(false);
      useTools.getState().set({ ftp: null });
    }
  };
  const { t } = useTranslation();
  const has = useHasVehicle();
  const [path, setPath] = useState("/");
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ kind: "rename" | "mkdir"; from?: string; value: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const ftp = useTools((s) => s.ftp);

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setError(null);
      setProblem(null);
      try {
        const l = await tools.ftpList(p);
        setEntries(l.entries);
        setProblem(l.problem ? (ftpErrorText(l.problem) ?? l.problem) : null);
        setPath(p);
      } catch (e) {
        setError(errorText(e));
        setEntries(null);
        setPath(p);
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (has) void load(path);
  }, [has]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!has) return <NeedVehicle />;

  const submitEdit = async () => {
    if (!edit || !edit.value.trim()) return setEdit(null);
    const name = edit.value.trim();
    if (edit.kind === "mkdir") await run(tools.ftpMkdir(joinPath(path, name)));
    else if (edit.from) await run(tools.ftpRename(joinPath(path, edit.from), joinPath(path, name)));
    setEdit(null);
    void load(path);
  };

  const crumbs = path === "/" ? [] : path.replace(/^\//, "").split("/");

  return (
    <div>
      <Header title={t("tools.pages.files")}>
        <button className="btn btn-ghost" title={t("tools.files.up")} disabled={path === "/"} onClick={() => load(parentPath(path))}>
          <ArrowUp size={14} />
        </button>
        <button className="btn btn-ghost" title={t("tools.files.refresh")} onClick={() => load(path)}>
          <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
        </button>
        <button className="btn" onClick={() => setEdit({ kind: "mkdir", value: "" })}>
          <FolderPlus size={14} />
          {t("tools.files.newFolder")}
        </button>
        <button
          className="btn btn-primary"
          disabled={!!ftp || busy}
          onClick={async () => {
            const p = await transfer(() => tools.ftpUpload(path));
            if (p) void load(path);
          }}
        >
          <Upload size={14} />
          {t("tools.files.upload")}
        </button>
      </Header>

      <div className="flex flex-wrap items-center gap-1 px-3 py-1.5 border-b border-line text-[11.5px]">
        {SHORTCUTS.map((s) => (
          <button key={s.path} onClick={() => load(s.path)} className={`px-1.5 py-0.5 rounded-sm ${path === s.path ? "bg-primary-soft text-primary" : "text-muted hover:text-fg hover:bg-raised"}`}>
            {t(`tools.files.places.${s.key}`)}
          </button>
        ))}
        <span className="mx-1 text-line">|</span>
        <button className="text-muted hover:text-fg num" onClick={() => load("/")}>
          /
        </button>
        {crumbs.map((c, i) => {
          const p = (path.startsWith("/") ? "/" : "") + crumbs.slice(0, i + 1).join("/");
          return (
            <span key={p} className="flex items-center gap-1">
              <button className="text-muted hover:text-fg num" onClick={() => load(p)}>
                {c}
              </button>
              {i < crumbs.length - 1 && <span className="text-dim">/</span>}
            </span>
          );
        })}
      </div>

      {ftp && (
        <div className="px-3 py-1.5 border-b border-line">
          <Bar value={frac(ftp)} label={t(`tools.files.${ftp.op}ing`, { path: ftp.path })} onCancel={() => void tools.ftpCancel()} />
        </div>
      )}

      {edit && (
        <form
          className="flex items-center gap-2 px-3 py-1.5 border-b border-line bg-raised/40"
          onSubmit={(e) => {
            e.preventDefault();
            void submitEdit();
          }}
        >
          <span className="text-[11.5px] text-muted">{t(edit.kind === "mkdir" ? "tools.files.newFolder" : "tools.files.renameTo")}</span>
          <input autoFocus className="input flex-1 num" value={edit.value} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onKeyDown={(e) => e.key === "Escape" && setEdit(null)} />
          <button className="btn btn-primary" type="submit">
            {t("tools.files.ok")}
          </button>
          <button className="btn btn-ghost" type="button" onClick={() => setEdit(null)}>
            {t("common.cancel")}
          </button>
        </form>
      )}

      {error && <p className="px-3 py-3 text-[12px] text-bad">{t("tools.files.listFailed", { error })}</p>}
      {problem && <p className="px-3 py-2 text-[12px] text-warn border-b border-line">{problem}</p>}
      {entries && entries.length === 0 && !error && <p className="px-3 py-3 text-[12px] text-dim">{t("tools.files.empty")}</p>}

      {entries && entries.length > 0 && (
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10.5px] text-dim text-start border-b border-line">
              <th className="font-normal px-3 py-1">{t("tools.files.name")}</th>
              <th className="font-normal px-3 py-1 text-end w-24">{t("tools.files.size")}</th>
              <th className="w-32" />
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => {
              const full = joinPath(path, e.name);
              return (
                <tr key={e.name} className="group border-b border-line/50 hover:bg-raised/50">
                  <td className="px-3 py-1">
                    <button className="flex items-center gap-2 text-start w-full" onClick={() => (e.dir ? load(full) : undefined)} onDoubleClick={() => !e.dir && !ftp && !busy && transfer(() => tools.ftpDownload(full))}>
                      {e.dir ? <Folder size={13} className="text-primary shrink-0" /> : <File size={13} className="text-dim shrink-0" />}
                      <span className={`num truncate ${e.dir ? "text-fg" : ""}`}>{e.name}</span>
                    </button>
                  </td>
                  <td className="px-3 py-1 text-end num text-muted">{e.dir ? "" : fmtBytes(e.size)}</td>
                  <td className="px-2 py-0.5">
                    <div className="flex justify-end gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                      {!e.dir && (
                        <button className="btn btn-ghost h-6 px-1.5" title={t("tools.files.download")} disabled={!!ftp || busy} onClick={() => transfer(() => tools.ftpDownload(full))}>
                          <Download size={13} />
                        </button>
                      )}
                      {!e.dir && (
                        <button className="btn btn-ghost h-6 px-1.5" title={t("tools.files.rename")} onClick={() => setEdit({ kind: "rename", from: e.name, value: e.name })}>
                          <Pencil size={13} />
                        </button>
                      )}
                      <button
                        className={`btn h-6 px-1.5 ${confirm === full ? "btn-danger" : "btn-ghost"}`}
                        title={t("common.delete")}
                        onBlur={() => setConfirm(null)}
                        onClick={async () => {
                          if (confirm !== full) return setConfirm(full);
                          setConfirm(null);
                          await run(tools.ftpRemove(full, e.dir), "tools.files.deleted", { name: e.name });
                          void load(path);
                        }}
                      >
                        <Trash2 size={13} />
                        {confirm === full && <span className="text-[11px]">{t("tools.files.confirmDelete")}</span>}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
