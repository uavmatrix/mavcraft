// Geotag photos from the open log: pick the photo folder, match photos to the
// camera shots the vehicle logged (or to the flight path by the photos' own
// time plus an offset), check them on the map, then write the positions.
// Tagged copies go to a "geotagged" folder unless the user asks to overwrite.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera, Check, FolderOpen, MapPin, Minus, Plus, Wand2 } from "lucide-react";
import { showsFolders } from "../../../lib/device";
import { tools } from "../../../lib/tools";
import { useApp } from "../../../lib/store";
import { api, fmtCamera, fmtLogTime, photoError, reviewError, useReview, type GeotagMode, type Photo, type Preview, type Written } from "../../../lib/review";
import { ReviewMap } from "./ReviewMap";
import { isolate } from "../../../lib/bidi";

export function GeotagPanel() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const toast = useApp((s) => s.toast);
  const [dir, setDir] = useState<string | null>(null);
  const [photos, setPhotos] = useState<Photo[] | null>(null);
  const [mode, setMode] = useState<GeotagMode>({ kind: "triggers", skip: 0 });
  const [offsetText, setOffsetText] = useState("0");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [inPlace, setInPlace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [written, setWritten] = useState<Written | null>(null);
  const [selPath, setSelPath] = useState<string | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);

  const scan = async (d: string) => {
    setBusy(true);
    try {
      const p = await api.scan(d);
      setDir(d);
      setPhotos(p);
      setWritten(null);
    } catch (e) {
      toast("error", reviewError(e));
    } finally {
      setBusy(false);
    }
  };

  // Match again when the photos, the log or the mode change.
  useEffect(() => {
    if (!photos || !info) return;
    let dead = false;
    const id = setTimeout(async () => {
      try {
        const p = await api.preview(mode);
        if (dead) return;
        setPreview(p);
        // No camera shots in the log: matching by time is the only way.
        if (mode.kind === "triggers" && p.triggers === 0 && p.log_has_utc) {
          const off = p.suggested_offset_s ?? 0;
          setOffsetText(String(off));
          setMode({ kind: "time", offsetS: off });
        }
      } catch (e) {
        if (!dead) toast("error", reviewError(e));
      }
    }, 150);
    return () => {
      dead = true;
      clearTimeout(id);
    };
  }, [photos, info, mode, toast]);

  useEffect(() => {
    setThumb(null);
    if (!selPath) return;
    let dead = false;
    void api.thumb(selPath).then((d) => !dead && setThumb(d), () => {});
    return () => {
      dead = true;
    };
  }, [selPath]);

  const write = async () => {
    setBusy(true);
    try {
      const w = await api.write(inPlace);
      setWritten(w);
      if (w.failed.length) toast("error", t("review.geo.someFailed", { count: w.failed.length, first: `${w.failed[0][0]}: ${photoError(w.failed[0][1])}` }));
    } catch (e) {
      toast("error", reviewError(e));
    } finally {
      setBusy(false);
    }
  };

  const withTime = useMemo(() => photos?.filter((p) => p.taken_us !== null).length ?? 0, [photos]);
  const rows = preview?.photos ?? [];
  // Looked up each time: a new offset or skip moves the photos.
  const sel = rows.find((m) => m.path === selPath) ?? null;
  const setOffset = (v: string) => {
    setOffsetText(v);
    const n = Number(v.replace(",", "."));
    if (isFinite(n)) setMode({ kind: "time", offsetS: n });
  };
  if (!info) return null;

  return (
    <div className="flex-1 flex min-h-0">
      <div className="w-[520px] shrink-0 border-e border-line flex flex-col min-h-0">
        <div className="p-3 flex flex-col gap-2.5 border-b border-line text-[12px]">
          <div className="flex items-center gap-2">
            <button className="btn h-7" disabled={busy} onClick={async () => {
              const d = await api.pickPhotos();
              if (d) await scan(d);
            }}>
              <FolderOpen size={13} />
              {dir ? t("review.geo.change") : t("review.geo.pick")}
            </button>
            {dir && (
              <span className="text-muted truncate" title={dir}>
                {t("review.geo.found", { count: photos?.length ?? 0, withTime })}
              </span>
            )}
          </div>
          {photos && (
            <>
              <div className="flex items-center gap-2">
                <span className="label w-16">{t("review.geo.match")}</span>
                <div className="seg">
                  <button data-on={mode.kind === "triggers"} disabled={!preview?.triggers} onClick={() => setMode({ kind: "triggers", skip: 0 })}>
                    <Camera size={11} className="inline -mt-px me-1" />
                    {t("review.geo.byTrigger", { count: preview?.triggers ?? 0 })}
                  </button>
                  <button data-on={mode.kind === "time"} onClick={() => setOffset(offsetText)}>
                    {t("review.geo.byTime")}
                  </button>
                </div>
              </div>
              {mode.kind === "triggers" ? (
                <div className="flex items-center gap-2">
                  <span className="label w-16">{t("review.geo.skip")}</span>
                  <button className="btn btn-ghost h-6 w-6 px-0" onClick={() => setMode({ kind: "triggers", skip: mode.skip - 1 })}>
                    <Minus size={12} />
                  </button>
                  <span className="num w-8 text-center">{mode.skip}</span>
                  <button className="btn btn-ghost h-6 w-6 px-0" onClick={() => setMode({ kind: "triggers", skip: mode.skip + 1 })}>
                    <Plus size={12} />
                  </button>
                  <span className="text-[11px] text-dim">{t("review.geo.skipHelp")}</span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="label w-16">{t("review.geo.offset")}</span>
                  <input className="input num w-28 h-6" value={offsetText} onChange={(e) => setOffset(e.target.value)} />
                  <span className="text-dim">s</span>
                  {preview?.suggested_offset_s != null && (
                    <button className="btn btn-ghost h-6 px-1.5 text-[11px]" onClick={() => setOffset(String(preview.suggested_offset_s))}>
                      <Wand2 size={12} />
                      {t("review.geo.suggest", { s: preview.suggested_offset_s })}
                    </button>
                  )}
                </div>
              )}
              {mode.kind === "time" && <p className="text-[11px] text-dim">{preview && !preview.log_has_utc ? t("review.geo.noLogTime") : t("review.geo.offsetHelp")}</p>}
              {preview && (
                <div className="flex items-center gap-2">
                  <span className={preview.matched === rows.length && rows.length ? "text-ok" : "text-warn"}>
                    {t("review.geo.matched", { matched: preview.matched, count: rows.length })}
                  </span>
                  {mode.kind === "triggers" && preview.triggers !== rows.length && <span className="text-[11px] text-warn">{t("review.geo.countDiffers", { shots: preview.triggers, photos: rows.length })}</span>}
                </div>
              )}
              <div className="flex items-center gap-3 pt-1">
                <button className="btn btn-primary" disabled={busy || !preview?.matched} onClick={() => void write()}>
                  <MapPin size={13} />
                  {t("review.geo.write", { count: preview?.matched ?? 0 })}
                </button>
                <label className="flex items-center gap-1.5 text-[11.5px] cursor-pointer">
                  <input type="checkbox" className="accent-(--primary)" checked={inPlace} onChange={(e) => setInPlace(e.target.checked)} />
                  {t("review.geo.inPlace")}
                </label>
              </div>
              <p className="text-[11px] text-dim -mt-1">{inPlace ? t("review.geo.inPlaceHelp") : t("review.geo.copyHelp")}</p>
              {written && (
                <button className="flex items-center gap-1.5 text-ok text-[12px] enabled:hover:underline self-start" disabled={!showsFolders} onClick={() => void tools.reveal(written.folder)}>
                  <Check size={13} />
                  {t("review.geo.done", { count: written.written })}
                </button>
              )}
            </>
          )}
          {!photos && <p className="text-[11.5px] text-dim">{t("review.geo.intro")}</p>}
        </div>
        <div className="flex-1 overflow-y-auto">
          <table className="w-full text-[11.5px]">
            <tbody>
              {rows.map((m, i) => {
                const p = photos?.find((x) => x.path === m.path);
                return (
                  <tr key={m.path} className={`border-b border-line/50 cursor-pointer ${sel?.path === m.path ? "bg-primary-soft" : "hover:bg-raised/50"}`} onClick={() => setSelPath(m.path)}>
                    <td className="ps-3 py-1 num text-dim w-8">{i + 1}</td>
                    <td className="py-1 truncate max-w-[150px]" title={m.name}>
                      {m.name}
                    </td>
                    <td className="py-1 num text-muted">{p?.taken_us != null ? fmtCamera(p.taken_us) : "–"}</td>
                    <td className="py-1 pe-3 text-end">
                      {m.status === "ok" ? (
                        <span className="num text-muted" title={isolate(`${m.lat.toFixed(7)}, ${m.lon.toFixed(7)}, ${m.alt.toFixed(1)} m`)}>
                          {m.trigger !== null ? `#${m.trigger + 1} · ` : ""}
                          {m.t !== null ? fmtLogTime(m.t) : ""}
                        </span>
                      ) : (
                        <span className="text-warn">{t(`review.geo.status.${m.status}`)}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <div className="relative flex-1 min-w-0">
        <ReviewMap photos={rows} selected={sel?.path ?? null} onPhoto={(m) => setSelPath(m.path)} />
        {sel && (
          <div className="absolute top-2 start-2 z-[500] w-[220px] rounded-lg border border-line bg-panel/95 shadow-lg p-2 text-[11px]">
            {thumb ? <img src={thumb} alt="" className="w-full rounded mb-1.5" /> : null}
            <div className="font-medium truncate">{sel.name}</div>
            {sel.status === "ok" ? (
              <div className="num text-muted">
                {sel.lat.toFixed(7)}, {sel.lon.toFixed(7)}
                <br />
                {t("review.geo.alt", { alt: sel.alt.toFixed(1) })}
                {sel.yaw !== null ? ` · ${isolate(`${Math.round(sel.yaw)}°`)}` : ""}
              </div>
            ) : (
              <div className="text-warn">{t(`review.geo.status.${sel.status}`)}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
