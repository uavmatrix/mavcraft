// Map drawer section for airspace and airports: what is drawn, the openAIP
// key, imported OpenAir files, the airport list and the Plan check.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { invoke } from "../lib/vehicleInvoke";
import { FileUp, RefreshCw, Trash2 } from "lucide-react";
import { CATEGORIES, COLORS, FLOOR_CHOICES, RING_CHOICES, useAirspacePrefs } from "../lib/airspace";
import { refreshStatus, startAirspaceData, useAirspaceData } from "../lib/airspaceData";
import { inTauri } from "../lib/core";
import { openExternal } from "../lib/help";
import { useApp } from "../lib/store";
import { fmtUnit } from "../lib/units";
import { fmtDistance } from "../lib/geo";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";
import { OnOff } from "./HeadingLegend";
import { locale } from "../lib/locale";

const FILLS = [0.06, 0.12, 0.22];
const FILL_NAMES = ["light", "medium", "strong"] as const;

export function AirspaceSection() {
  const { t } = useTranslation();
  const p = useAirspacePrefs();
  const st = useAirspaceData((s) => s.status);
  const toast = useApp((s) => s.toast);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    startAirspaceData();
    void refreshStatus();
  }, []);

  const saveKey = async (v: string) => {
    if (!inTauri) return;
    const where = await invoke<string>("airspace_set_key", { key: v }).catch(() => null);
    setKey("");
    await refreshStatus();
    if (where) toast("ok", t(v.trim() ? (where === "session" ? "airspace.keySession" : "airspace.keySaved") : "airspace.keyRemoved"));
    // Fetch for the map now that there is a key.
    useAirspaceData.setState((s) => ({ rev: s.rev + 1 }));
  };

  const importFiles = async () => {
    if (!inTauri) return;
    const res = await invoke<{ name: string; count: number; skipped: number; error: string | null }[]>("airspace_import").catch((e) => {
      toast("error", String(e?.detail ?? e));
      return [];
    });
    for (const r of res) {
      if (r.error) toast("error", t("airspace.importFailed", { name: r.name, error: r.error }));
      else toast("ok", t("airspace.imported", { name: r.name, count: r.count, skipped: r.skipped }));
    }
  };

  const updateAirports = async () => {
    if (!inTauri) return;
    setBusy(true);
    try {
      const n = await invoke<number>("airports_update");
      toast("ok", t("airspace.airportsUpdated", { count: n }));
    } catch (e) {
      toast("error", t("airspace.airportsFailed", { error: String((e as { detail?: string })?.detail ?? e) }));
    } finally {
      setBusy(false);
      void refreshStatus();
    }
  };

  const err = st?.lastError;
  // Plain words for what went wrong and what to do, then openAIP's own reason.
  const why = err ? `${t(`airspace.err.${st?.errorKind ?? "other"}`, { defaultValue: t("airspace.err.other") })} (${err})` : "";
  const keyState = !st?.hasKey
    ? t("airspace.noKey")
    : err
      ? why
      : st.fetching
        ? t("airspace.fetching")
        : !st.airports
          ? t("airspace.needAirports")
          : t("airspace.keyOk");
  // With nothing to draw, the class, height and fill options below change
  // nothing on the map; say why right where they are.
  const files = st?.imported?.reduce((n, f) => n + f.count, 0) ?? 0;
  const empty = !!st?.loaded && !files && !st.openaip_airspace;
  const updated = st?.airports_updated ? new Date(st.airports_updated * 1000).toLocaleDateString(locale()) : null;

  return (
    <Fold id="airspace" testId="airspace-settings" title={t("airspace.title")} summary={p.show ? t("common.on") : t("common.off")}>
      <Row label={t("airspace.show")}>
        <OnOff on={p.show} set={(v) => p.set({ show: v })} />
      </Row>
      {p.show && empty && (
        <div role="status" data-testid="airspace-empty" className="mx-3 my-1.5 rounded-[6px] border border-warn/50 bg-warn/10 px-2.5 py-2 text-xs leading-relaxed">
          {!st?.hasKey ? t("airspace.emptyNoKey") : err ? keyState : !p.autoFetch ? t("airspace.emptyNoFetch") : st.fetching ? t("airspace.fetching") : t("airspace.emptyZoom")}
          {!st?.hasKey && (
            <div className="flex gap-1 mt-1.5">
              <button className="btn h-6 px-2 text-xs" onClick={() => keyInput.current?.focus()}>
                {t("airspace.addKey")}
              </button>
              <button className="btn h-6 px-2 text-xs" onClick={() => void importFiles()}>
                <FileUp size={12} /> {t("airspace.import")}
              </button>
            </div>
          )}
        </div>
      )}
      <div className="px-3 py-1.5 border-b border-line/60 flex flex-wrap gap-1">
        {CATEGORIES.map((c) => (
          <button key={c} className={`btn h-6 px-1.5 text-xs ${p[c] ? "" : "opacity-45"}`} disabled={!p.show} onClick={() => p.set({ [c]: !p[c] })} title={t(`airspace.catHelp.${c}`)}>
            <i className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: COLORS[c] }} />
            {t(`airspace.cat.${c}`)}
          </button>
        ))}
      </div>
      <Row label={t("airspace.maxFloor")} help={t("airspace.maxFloorHelp")}>
        <select className="input w-40 text-xs" value={p.maxFloorM} disabled={!p.show} onChange={(e) => p.set({ maxFloorM: Number(e.target.value) })}>
          {FLOOR_CHOICES.map((m) => (
            <option key={m} value={m}>
              {m ? t("airspace.below", { h: fmtUnit("alt", m, 0) }) : t("airspace.all")}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("airspace.fill")}>
        <div className="seg">
          {FILLS.map((f, i) => (
            <button key={f} data-on={Math.abs(p.fill - f) < 0.001} disabled={!p.show} onClick={() => p.set({ fill: f })}>
              {t(`airspace.fills.${FILL_NAMES[i]}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("airspace.planCheck")} help={t("airspace.planCheckHelp")}>
        <OnOff on={p.planCheck} set={(v) => p.set({ planCheck: v })} />
      </Row>

      <Row label={t("airspace.openaip")} help={keyState}>
        <input
          ref={keyInput}
          className="input num text-xs w-36"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          placeholder={st?.hasKey ? "••••••••" : t("airspace.keyPlaceholder")}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void saveKey(key)}
        />
        <button className="btn h-7 px-2 text-xs" disabled={!key.trim()} onClick={() => void saveKey(key)}>
          {t("common.save")}
        </button>
        {st?.hasKey && (
          <button className="btn btn-ghost h-7 w-7 p-0 text-bad" title={t("airspace.removeKey")} onClick={() => void saveKey("")}>
            <Trash2 size={13} />
          </button>
        )}
      </Row>
      <p className="px-3 pt-1 text-[10.5px] text-dim">
        {t("airspace.keyHelp")}{" "}
        <button className="underline decoration-dotted hover:text-fg" onClick={() => void openExternal("https://www.openaip.net")}>
          openaip.net
        </button>
      </p>
      <Row label={t("airspace.autoFetch")} help={t("airspace.autoFetchHelp", { countries: st?.countries ?? 0, count: st?.openaip_airspace ?? 0 })}>
        <OnOff on={p.autoFetch} set={(v) => p.set({ autoFetch: v })} />
        <button className="btn btn-ghost h-7 w-7 p-0" title={t("airspace.clearCache")} disabled={!st?.countries} onClick={() => inTauri && void invoke("airspace_clear_cache")}>
          <Trash2 size={13} />
        </button>
      </Row>
      <Row label={t("airspace.files")} help={t("airspace.filesHelp")}>
        <button className="btn h-7 px-2 text-xs" onClick={() => void importFiles()}>
          <FileUp size={13} /> {t("airspace.import")}
        </button>
      </Row>
      {st?.imported?.map((f) => (
        <div key={f.name} className="flex items-center gap-2 px-3 py-1 border-b border-line/60 text-xs">
          <span className="flex-1 truncate" title={f.name}>
            {f.name}
          </span>
          <span className="num text-dim">{t("airspace.count", { count: f.count })}</span>
          <button className="btn btn-ghost h-6 w-6 p-0 text-bad" title={t("airspace.removeFile")} onClick={() => inTauri && void invoke("airspace_remove_import", { name: f.name })}>
            <Trash2 size={12} />
          </button>
        </div>
      ))}

      <Row label={t("airspace.airports")}>
        <OnOff on={p.airports} set={(v) => p.set({ airports: v })} />
      </Row>
      <Row label={t("airspace.heliports")}>
        <OnOff on={p.heliports} set={(v) => p.set({ heliports: v })} />
      </Row>
      <Row label={t("airspace.ring")} help={t("airspace.ringHelp")}>
        <select className="input w-24 text-xs" value={p.ringKm} onChange={(e) => p.set({ ringKm: Number(e.target.value) })}>
          {RING_CHOICES.map((k) => (
            <option key={k} value={k}>
              {/* Whole kilometres read "3 km", not "3.00 km". */}
              {k ? fmtDistance(k * 1000).replace(/\.00 /, " ") : t("common.off")}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("airspace.airportList")} help={st?.updatingAirports || busy ? t("airspace.downloading") : st?.airports ? updated ? t("airspace.airportCount", { count: st.airports, date: updated }) : t("airspace.airportCountNoDate", { count: st.airports }) : t("airspace.noAirports")}>
        <button className="btn h-7 px-2 text-xs" disabled={busy || st?.updatingAirports} onClick={() => void updateAirports()}>
          <RefreshCw size={13} className={busy || st?.updatingAirports ? "animate-spin" : ""} /> {t("airspace.update")}
        </button>
      </Row>
      <p className="px-3 py-1.5 text-[10.5px] text-dim">{t("airspace.attribution")}</p>
      <ResetSection prefs={useAirspacePrefs} />
    </Fold>
  );
}
