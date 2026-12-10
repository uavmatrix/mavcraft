// Map drawer › 3D view: where terrain and buildings come from, terrain
// exaggeration, the user's own Cesium ion token and Google key (in the OS
// keychain), and this month's use of the paid services.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, KeyRound, Lock, X } from "lucide-react";
import {
  BUILDINGS,
  TERRAINS,
  currentUsage,
  loadKeys,
  maskKey,
  needsKey,
  saveKey,
  testKey,
  useKeys,
  useMap3d,
  useUsage,
  type KeyId,
  type KeyTest,
} from "../../lib/map3d";
import { useApp } from "../../lib/store";
import { Row, SectionTitle } from "../ParamControls";

function Radio<T extends string>({ value, on, onPick, name, note, keyed, tag }: { value: T; on: boolean; onPick: (v: T) => void; name: string; note: string; keyed?: boolean; tag?: { text: string; tone: "ok" | "warn" } }) {
  return (
    <button className="w-full text-start flex items-start gap-2.5 px-3 py-1.5 hover:bg-white/[.03]" data-on={on} onClick={() => onPick(value)}>
      <span className={`mt-[3px] w-3.5 h-3.5 rounded-full border shrink-0 grid place-items-center ${on ? "border-primary" : "border-line"}`}>
        {on && <span className="w-2 h-2 rounded-full bg-primary" />}
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-sm">{name}</span>
        <span className="block text-[10.5px] text-dim">{note}</span>
      </span>
      {tag && <span className={`text-[10.5px] px-1.5 py-0.5 rounded ${tag.tone === "ok" ? "bg-ok/15 text-ok" : "bg-warn/15 text-warn"}`}>{tag.text}</span>}
      {keyed && <KeyRound size={12} className="mt-1 text-dim shrink-0" />}
    </button>
  );
}

export function Map3DSection() {
  const { t } = useTranslation();
  const p = useMap3d();
  const maptiler = useApp((s) => !!s.settings.mapTokens.maptiler?.trim());
  const usage = currentUsage(useUsage());
  useEffect(() => {
    void loadKeys();
  }, []);
  return (
    <div>
      <SectionTitle>{t("map3d.section")}</SectionTitle>
      <p className="px-3 -mt-0.5 pb-1 text-[10.5px] text-dim">{t("map3d.sectionHelp")}</p>
      <h5 className="px-3 pt-1.5 pb-0.5 text-[10.5px] text-dim uppercase tracking-wider">{t("map3d.terrain")}</h5>
      {TERRAINS.map((x) => (
        <Radio
          key={x}
          value={x}
          on={p.terrain === x}
          onPick={(v) => p.set({ terrain: v })}
          name={t(`map3d.terrainName.${x}`)}
          note={t(`map3d.terrainNote.${x}`)}
          keyed={!!needsKey(x) && !(x === "maptiler" && maptiler)}
        />
      ))}
      <Row label={t("map3d.exaggeration")} help={t("map3d.exaggerationHelp")}>
        <input
          type="range"
          min={1}
          max={3}
          step={0.1}
          value={p.exaggeration}
          onChange={(e) => p.set({ exaggeration: Number(e.target.value) })}
          className="w-32 accent-primary"
          aria-label={t("map3d.exaggeration")}
        />
        <span className="num text-xs w-9 text-end">×{p.exaggeration.toFixed(1)}</span>
      </Row>
      <h5 className="px-3 pt-2 pb-0.5 text-[10.5px] text-dim uppercase tracking-wider">{t("map3d.buildings")}</h5>
      {BUILDINGS.map((x) => (
        <Radio
          key={x}
          value={x}
          on={p.buildings === x}
          onPick={(v) => p.set({ buildings: v })}
          name={t(`map3d.buildingsName.${x}`)}
          note={t(`map3d.buildingsNote.${x}`)}
          tag={x === "osm" ? { text: t("map3d.freeTier"), tone: "ok" } : x === "google" ? { text: t("map3d.paidByYou"), tone: "warn" } : undefined}
        />
      ))}
      <h5 className="px-3 pt-2.5 pb-0.5 text-[10.5px] text-dim uppercase tracking-wider flex items-center gap-1">
        <KeyRound size={11} /> {t("map3d.keys")}
      </h5>
      <KeyField id="cesium" label={t("map3d.cesiumKey")} help={t("map3d.cesiumHelp")} />
      <KeyField id="google" label={t("map3d.googleKey")} help={t("map3d.googleHelp")} />
      <p className="px-3 pt-1 pb-2 text-[10.5px] text-dim flex items-center gap-1">
        <Lock size={11} /> {t("map3d.keychain")}
      </p>
      <div className="px-3 py-1.5">
        <div className="text-sm">{t("map3d.usage")}</div>
        <div className="num text-xs text-dim">{t("map3d.usageLine", { google: usage.google, ion: usage.ion })}</div>
      </div>
      <Row label={t("map3d.limit")}>
        <input
          className="input w-20 num text-end"
          inputMode="numeric"
          value={p.googleMonthlyLimit}
          onChange={(e) => {
            const n = Math.round(Number(e.target.value));
            if (Number.isFinite(n) && n >= 0) p.set({ googleMonthlyLimit: n });
          }}
        />
      </Row>
      <Row label={t("map3d.warn")}>
        <div className="seg">
          {[false, true].map((on) => (
            <button key={String(on)} data-on={p.warnUsage === on} onClick={() => p.set({ warnUsage: on })}>
              {t(on ? "common.on" : "common.off")}
            </button>
          ))}
        </div>
      </Row>
    </div>
  );
}

/** A key: shown masked once saved; paste, test, save or remove. */
function KeyField({ id, label, help }: { id: KeyId; label: string; help: string }) {
  const { t } = useTranslation();
  const saved = useKeys((s) => s.keys[id] ?? "");
  const stored = useKeys((s) => s.stored[id]);
  const [v, setV] = useState("");
  const [editing, setEditing] = useState(false);
  const [test, setTest] = useState<KeyTest | "busy" | null>(null);
  const shown = editing || !saved;
  const run = async (key: string) => {
    setTest("busy");
    setTest(await testKey(id, key));
  };
  const save = async () => {
    const k = v.trim();
    if (!k) return;
    await saveKey(id, k);
    setV("");
    setEditing(false);
    void run(k);
  };
  return (
    <div className="px-3 py-1.5 border-b border-line/60">
      <div className="text-sm mb-1">{label}</div>
      <div className="flex items-center gap-1">
        {shown ? (
          <input
            className="input num text-xs flex-1"
            type="password"
            spellCheck={false}
            autoComplete="off"
            placeholder={t("map3d.paste")}
            value={v}
            onChange={(e) => {
              setV(e.target.value);
              setTest(null);
            }}
            onKeyDown={(e) => e.key === "Enter" && void save()}
          />
        ) : (
          <button className="input num text-xs flex-1 text-start truncate" onClick={() => setEditing(true)} title={t("map3d.paste")}>
            {maskKey(saved)}
          </button>
        )}
        {test && test !== "busy" && (
          <span className={`text-[10.5px] px-1.5 py-0.5 rounded flex items-center gap-0.5 ${test === "ok" ? "bg-ok/15 text-ok" : "bg-bad/15 text-bad"}`}>
            {test === "ok" ? <Check size={11} /> : <X size={11} />}
            {t(`map3d.result.${test}`)}
          </span>
        )}
        {shown ? (
          <button className="btn h-7 px-2 text-xs" disabled={!v.trim()} onClick={() => void save()}>
            {t("map3d.save")}
          </button>
        ) : (
          <>
            <button className="btn h-7 px-2 text-xs" disabled={test === "busy"} onClick={() => void run(saved)}>
              {t("map3d.test")}
            </button>
            <button className="btn btn-ghost h-7 px-1.5 text-xs text-bad" title={t("map3d.remove")} aria-label={t("map3d.remove")} onClick={() => void saveKey(id, "").then(() => setTest(null))}>
              <X size={13} />
            </button>
          </>
        )}
      </div>
      <em className="block not-italic text-[10.5px] text-dim mt-1">{stored === "session" ? t("map3d.session") : help}</em>
    </div>
  );
}
