// PX4 airframe: pick a vehicle type, preview its rotor layout, apply and
// reboot. PX4 loads the airframe's defaults on the next boot.
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { airframeClassOf, airframeGroups, rotorLayout, usePx4Meta, type Airframe } from "../../../lib/px4";
import { airframeGlyph, airframeIconSvg } from "../../../components/airframeIcon";
import { SectionTitle } from "../../../components/ParamControls";
import { FrameDiagram, FrameLegend } from "../FrameDiagram";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "./MetaParam";
import { OrientationPicker } from "../../../components/BoardOrientation";

export function Px4AirframePage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const list = usePx4Meta((s) => s.airframes);
  const current = useApp((s) => s.params.SYS_AUTOSTART?.value ?? 0);
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const groups = useMemo(() => (list ? airframeGroups(list) : []), [list]);
  const currentFrame = list?.find((a) => a.id === current);
  const [cls, setCls] = useState<string | null>(null);
  const [pick, setPick] = useState<Airframe | null>(null);
  const [busy, setBusy] = useState(false);
  // An airframe the list doesn't know (custom or simulator ids) opens on the
  // vehicle's own kind, not on Copter.
  const kind = useApp((s) => s.profile?.kind);
  const ownClass = kind ? airframeClassOf(kind.class, kind.vtol) : null;
  const shownClass = cls ?? currentFrame?.class ?? (groups.some(([c]) => c === ownClass) ? ownClass : null) ?? groups[0]?.[0] ?? null;
  const shown = groups.find(([c]) => c === shownClass)?.[1] ?? [];
  const live = rotorLayout(params);

  const apply = async () => {
    if (!pick) return;
    setBusy(true);
    const ok = await run(core.px4SetAirframe(pick.id, true), "setup.px4.airframe.applied", { name: pick.name });
    setBusy(false);
    if (ok !== undefined) setPick(null);
  };

  return (
    <div>
      <SectionTitle>{t("setup.px4.airframe.title")}</SectionTitle>
      <div className="mx-3 rounded-lg border border-line bg-panel p-3 flex gap-4 items-center">
        {live ? (
          <FrameDiagram layout={live} size={130} numbered />
        ) : currentFrame ? (
          <AirframeIcon airframe={currentFrame} size={110} />
        ) : (
          <div className="w-[130px] h-[130px] grid place-items-center text-[11px] text-dim">–</div>
        )}
        <div className="flex-1 min-w-0">
          <small className="text-[10.5px] text-dim">{t("setup.px4.airframe.current")}</small>
          <b className="block text-[15px]">{currentFrame?.name ?? (current ? t("setup.px4.airframe.custom", { id: current }) : t("setup.px4.airframe.none"))}</b>
          <span className="text-[11.5px] text-muted">
            {currentFrame ? `${currentFrame.type} · ${current}` : ""}
          </span>
          {live && (
            <div className="mt-2">
              <FrameLegend numbered />
            </div>
          )}
        </div>
      </div>

      <SectionTitle>{t("setup.px4.airframe.choose")}</SectionTitle>
      <Lead>{t("setup.px4.airframe.lead")}</Lead>
      {!list ? (
        <p className="px-3 text-[11.5px] text-dim">{t("setup.working")}</p>
      ) : (
        <>
          <div className="px-3 pb-2 flex flex-wrap gap-1">
            {groups.map(([c, items]) => (
              <button
                key={c}
                className={`btn h-6 px-2 text-[11px] ${c === shownClass ? "btn-primary" : ""}`}
                onClick={() => {
                  setCls(c);
                  setPick(null);
                }}
              >
                {t(`setup.px4.airframe.class.${c}`, { defaultValue: c })} <span className="opacity-60 num">{items.length}</span>
              </button>
            ))}
          </div>
          <div className="px-3 grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-1.5">
            {shown.map((a) => {
              const on = pick?.id === a.id;
              const isCurrent = a.id === current;
              return (
                <button
                  key={a.id}
                  onClick={() => setPick(isCurrent ? null : a)}
                  title={`${a.name} · ${a.type} · ${a.id}`}
                  className={`text-start rounded-md border p-1.5 flex gap-2.5 items-center ${
                    on ? "border-primary bg-primary-soft" : isCurrent ? "border-ok/60 bg-panel" : "border-line bg-panel hover:border-dim"
                  }`}
                >
                  <AirframeIcon airframe={a} />
                  <span className="min-w-0">
                    <b className="block text-[12px] leading-tight">{a.name}</b>
                    <span className="block text-[10.5px] text-dim">
                      {a.type} · <span className="num">{a.id}</span>
                    </span>
                    {isCurrent && <span className="text-[10px] text-ok">✓ {t("setup.px4.airframe.inUse")}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          {pick && (
            <div className="mx-3 mt-2 rounded-lg border border-primary/60 bg-primary-soft p-2.5 flex items-center gap-3">
              <span className="flex-1 text-[11.5px]">{t("setup.px4.airframe.confirm", { name: pick.name })}</span>
              <button className="btn btn-ghost" onClick={() => setPick(null)}>
                {t("common.cancel")}
              </button>
              <button className="btn btn-primary" disabled={armed || busy} onClick={apply}>
                {busy ? t("setup.working") : t("setup.px4.airframe.apply")}
              </button>
            </div>
          )}
          {armed && <p className="px-3 pt-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
        </>
      )}

      {/* Board rotation and the mixer take effect at once on PX4: not while armed. */}
      <fieldset disabled={armed} className="min-w-0">
        <SectionTitle>{t("setup.orientation")}</SectionTitle>
        <OrientationPicker name="SENS_BOARD_ROT" label={t("setup.px4.boardRotation")} px4Meta help={t("setup.rebootNeeded")} live defaultOpen />
        <MetaParam name="CA_AIRFRAME" label={t("setup.px4.mixer")} />
      </fieldset>
    </div>
  );
}

/** The airframe's picture, map style: an orange line icon on a dark tile, nose parts lighter. */
function AirframeIcon({ airframe, size = 44 }: { airframe: Airframe; size?: number }) {
  const svg = useMemo(() => airframeIconSvg(airframeGlyph(airframe), size, "var(--primary)", ICON_NOSE), [airframe, size]);
  const box = Math.round(size * 1.18);
  return (
    <span
      className="shrink-0 rounded-lg bg-[#0b0b0b] grid place-items-center"
      style={{ width: box, height: box, marginInline: size > 60 ? (130 - box) / 2 : undefined }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

const ICON_NOSE = "oklch(0.84 0.1 60)";
