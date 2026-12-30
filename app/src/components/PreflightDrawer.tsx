// The Preflight drawer: automatic checks that go green or red from live
// telemetry, manual items to tick, and an editor for the list of each vehicle type.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { contentName, pluginName, runningManifests, usePlugins } from "../lib/plugins";
import { addChecklist, checklistAdded, checklistProfiles } from "../lib/pluginContent";
import { ArrowDown, ArrowUp, Check, CircleAlert, Pencil, Plus, Puzzle, RotateCcw, X } from "lucide-react";
import { heardTelemetry, useApp } from "../lib/store";
import {
  AUTO_CHECKS,
  PROFILES,
  THRESHOLDS,
  itemsFor,
  moveItem,
  newItemId,
  profileOf,
  resetItems,
  resetTicks,
  setItems,
  toggleTick,
  useChecklist,
  usePreflight,
  type AutoCheck,
  type ChecklistItem,
  type ItemState,
  type Level,
  type Profile,
} from "../lib/preflight";
import { Row, SectionTitle } from "./ParamControls";
import { Fold } from "./Fold";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { AutopilotChecksSection } from "./AutopilotChecks";

const DOT: Record<Level, string> = { ok: "bg-ok", bad: "bg-bad", unknown: "bg-warn" };
const TEXT: Record<Level, string> = { ok: "text-fg", bad: "text-bad", unknown: "text-warn" };

export function PreflightDrawer() {
  const { t } = useTranslation();
  const c = useChecklist();
  const editing = usePreflight((p) => p.editing);
  const set = usePreflight((p) => p.set);
  const override = usePreflight((p) => p.override);
  const warnOnArm = usePreflight((p) => p.settings.warnOnArm);
  const save = usePreflight((p) => p.save);
  const tel = useApp(heardTelemetry);
  const params = useApp((s) => s.params);
  const detected = profileOf(tel, params);
  const pct = c.total ? (c.passed / c.total) * 100 : 0;
  const autos = c.rows.filter((r) => r.item.kind === "auto");
  const manuals = c.rows.filter((r) => r.item.kind === "manual");
  // The autopilot's own checks come first when it reports them; that section is the open one.
  const hasAutopilotChecks = tel?.firmware === "px4" || tel?.firmware === "ardupilot";

  return (
    <div className="pb-3">
      {/* profile, progress and actions */}
      <div className="px-3 pt-2.5 pb-2 border-b border-line/60">
        <div className="flex items-center gap-2">
          <div className="seg">
            {PROFILES.map((p) => (
              <button
                key={p}
                data-on={c.profile === p}
                title={p === detected ? t("preflight.detected") : undefined}
                onClick={() => set({ override: p === detected ? null : p })}
              >
                {t(`preflight.profile.${p}`)}
                {p === detected && !override && <span className="ms-0.5 opacity-70">•</span>}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("preflight.resetTicks")} onClick={resetTicks}>
            <RotateCcw size={12} />
          </button>
          <button className={`btn h-6 w-6 p-0 ${editing ? "btn-primary" : "btn-ghost"}`} title={t(editing ? "preflight.doneEditing" : "preflight.edit")} onClick={() => set({ editing: !editing })}>
            {editing ? <Check size={12} /> : <Pencil size={12} />}
          </button>
        </div>
        <div className="flex items-center gap-2 mt-2">
          <div className="flex-1 h-1.5 rounded-full bg-raised overflow-hidden">
            <div className={`h-full rounded-full transition-[width] ${c.complete ? "bg-ok" : "bg-primary"}`} style={{ width: `${pct}%` }} />
          </div>
          <span className={`num text-[11px] ${c.complete ? "text-ok font-semibold" : "text-muted"}`}>
            {c.complete ? t("preflight.complete") : t("preflight.progress", { passed: c.passed, total: c.total })}
          </span>
        </div>
        {!tel && <p className="text-[10.5px] text-dim mt-1.5">{t("preflight.noVehicle")}</p>}
        {tel?.armed && <p className="text-[10.5px] text-warn mt-1.5">{t("preflight.armedNote")}</p>}
      </div>

      {!editing && <AutopilotChecksSection />}
      {editing ? (
        <Editor profile={c.profile} />
      ) : (
        <>
          <Fold id="automatic" defaultOpen={!hasAutopilotChecks} title={t("preflight.automatic")} summary={t("fold.done", { done: autos.filter((r) => r.passed).length, total: autos.length })}>
          {autos.map((r) => (
            <AutoRow key={r.item.id} r={r} />
          ))}
          {autos.length === 0 && <p className="px-3 py-1 text-[11px] text-dim">{t("preflight.none")}</p>}
          </Fold>
          <Fold id="manual" title={t("preflight.manual")} summary={t("fold.done", { done: manuals.filter((r) => r.passed).length, total: manuals.length })}>
          {manuals.map((r) => (
            <ManualRow key={r.item.id} r={r} />
          ))}
          {manuals.length === 0 && <p className="px-3 py-1 text-[11px] text-dim">{t("preflight.none")}</p>}
          </Fold>
        </>
      )}

      <Fold id="options" title={t("preflight.options")} summary={`${t("preflight.warnOnArm")}: ${t(warnOnArm ? "common.on" : "common.off")}`}>
      <Row label={t("preflight.warnOnArm")} help={t("preflight.warnOnArmHelp")}>
        <div className="seg">
          <button data-on={warnOnArm} onClick={() => save({ warnOnArm: true })}>
            {t("common.on")}
          </button>
          <button data-on={!warnOnArm} onClick={() => save({ warnOnArm: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      </Fold>
    </div>
  );
}

function AutoRow({ r }: { r: ItemState }) {
  const res = r.result!;
  return (
    <div className="flex items-center gap-2 px-3 py-0.5 min-h-[26px] border-b border-line/40" title={res.detail}>
      <i className={`w-2 h-2 rounded-full shrink-0 ${DOT[res.level]}`} />
      {r.plugin && <Puzzle size={11} className="text-dim shrink-0" data-testid="preflight-plugin-item" />}
      <span className={`flex-1 min-w-0 wrap-break-word leading-tight text-[12px] ${res.level === "bad" ? "text-bad" : ""}`}>{r.label}</span>
      <b className={`num font-medium text-[11.5px] leading-tight text-end min-w-0 max-w-[35%] wrap-break-word ${TEXT[res.level]}`}>{res.value}</b>
      <span className="num text-[10px] text-dim w-[58px] text-end whitespace-nowrap">{res.rule}</span>
    </div>
  );
}

function ManualRow({ r }: { r: ItemState }) {
  return (
    <button className="w-full flex items-center gap-2 px-3 py-0.5 min-h-[26px] border-b border-line/40 hover:bg-raised text-start" onClick={() => toggleTick(r.item.id)}>
      <span
        className={`w-3.5 h-3.5 rounded-[3px] border shrink-0 flex items-center justify-center ${r.passed ? "bg-ok border-ok text-bg" : "border-line bg-bg"}`}
      >
        {r.passed && <Check size={10} strokeWidth={3} />}
      </span>
      <span className={`flex-1 min-w-0 wrap-break-word leading-tight text-[12px] ${r.passed ? "text-muted" : ""}`}>{r.label}</span>
    </button>
  );
}

// ---------------------------------------------------------------- editor

function Editor({ profile }: { profile: Profile }) {
  const { t } = useTranslation();
  const settings = usePreflight((p) => p.settings);
  const items = itemsFor(profile, settings);
  const [text, setText] = useState("");
  const update = (next: ChecklistItem[]) => setItems(profile, next);
  const present = new Set(items.map((i) => i.check).filter(Boolean));
  const missing = AUTO_CHECKS.filter((c) => !present.has(c));
  const add = () => {
    const label = text.trim();
    if (!label) return;
    update([...items, { id: newItemId(), kind: "manual", label }]);
    setText("");
  };
  return (
    <div>
      <SectionTitle>{t("preflight.editTitle", { profile: t(`preflight.profile.${profile}`) })}</SectionTitle>
      {items.map((it, i) => (
        <EditRow
          key={it.id}
          it={it}
          first={i === 0}
          last={i === items.length - 1}
          onMove={(d) => update(moveItem(items, i, i + d))}
          onRemove={() => update(items.filter((x) => x.id !== it.id))}
          onChange={(p) => update(items.map((x) => (x.id === it.id ? { ...x, ...p } : x)))}
        />
      ))}
      <div className="px-3 pt-2 flex gap-1.5">
        <input
          className="input flex-1"
          placeholder={t("preflight.addPlaceholder")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <button className="btn" disabled={!text.trim()} onClick={add}>
          <Plus size={12} /> {t("preflight.add")}
        </button>
      </div>
      {missing.length > 0 && (
        <div className="px-3 pt-1.5 flex gap-1.5">
          <select
            className="input flex-1"
            value=""
            onChange={(e) => {
              const check = e.target.value as AutoCheck;
              if (check) update([...items.filter((x) => x.kind === "auto"), { id: `a.${check}`, kind: "auto", check }, ...items.filter((x) => x.kind === "manual")]);
            }}
          >
            <option value="">{t("preflight.addCheck")}</option>
            {missing.map((c) => (
              <option key={c} value={c}>
                {t(`preflight.check.${c}`)}
              </option>
            ))}
          </select>
        </div>
      )}
      <PluginChecklists profile={profile} />
      <div className="px-3 pt-2">
        <button className="btn w-full" onClick={() => resetItems(profile)}>
          <RotateCcw size={12} /> {t("preflight.restoreDefaults")}
        </button>
      </div>
    </div>
  );
}

/** Checklists from running plugins that fit this profile and aren't in the list yet. */
function PluginChecklists({ profile }: { profile: Profile }) {
  const { t } = useTranslation();
  const st = usePlugins((s) => s.state);
  const settings = usePreflight((p) => p.settings);
  const lists = runningManifests(st).flatMap((m) =>
    (m.checklists ?? []).filter((c) => checklistProfiles(c).includes(profile) && !checklistAdded(m, c, settings, profile)).map((c) => ({ m, c })),
  );
  if (!lists.length) return null;
  return (
    <div className="px-3 pt-1.5 flex gap-1.5">
      <select
        className="input flex-1"
        value=""
        data-testid="preflight-plugin-checklist"
        onChange={(e) => {
          const x = lists.find((y) => `${y.m.id}/${y.c.id}` === e.target.value);
          if (x) addChecklist(x.m, x.c, profile);
        }}
      >
        <option value="">{t("plugins.content.addFromPlugin")}</option>
        {lists.map(({ m, c }) => (
          <option key={`${m.id}/${c.id}`} value={`${m.id}/${c.id}`}>
            {contentName(m, c)} · {pluginName(m)} ({c.items.length})
          </option>
        ))}
      </select>
    </div>
  );
}

function EditRow({
  it,
  first,
  last,
  onMove,
  onRemove,
  onChange,
}: {
  it: ChecklistItem;
  first: boolean;
  last: boolean;
  onMove: (d: 1 | -1) => void;
  onRemove: () => void;
  onChange: (p: Partial<ChecklistItem>) => void;
}) {
  const { t } = useTranslation();
  const th = it.check ? THRESHOLDS[it.check] : undefined;
  // The altitude limit is kept in metres and edited in the user's altitude unit.
  const alt = it.check === "alt";
  const u = useUnits();
  const label = it.label ?? (it.key ? t(it.key) : it.check ? t(`preflight.check.${it.check}`) : "");
  return (
    <div className="flex items-center gap-1 px-2 py-0.5 min-h-[30px] border-b border-line/40">
      <div className="flex flex-col">
        <button className="text-dim hover:text-fg disabled:opacity-30 h-3 leading-none" disabled={first} title={t("preflight.up")} onClick={() => onMove(-1)}>
          <ArrowUp size={10} />
        </button>
        <button className="text-dim hover:text-fg disabled:opacity-30 h-3 leading-none" disabled={last} title={t("preflight.down")} onClick={() => onMove(1)}>
          <ArrowDown size={10} />
        </button>
      </div>
      {it.kind === "auto" ? (
        <span className="flex-1 min-w-0 text-[12px] leading-tight flex items-center gap-1">
          <CircleAlert size={10} className="text-dim shrink-0" />
          <span className="min-w-0 wrap-break-word">{label}</span>
        </span>
      ) : (
        <input className="input h-6 flex-1 text-[12px]" value={label} onChange={(e) => onChange({ label: e.target.value, key: undefined })} />
      )}
      {th && (
        <>
          <input
            className="input h-6 w-16 num text-end text-[11px]"
            type="number"
            step={alt && unitOf("alt", u) !== "m" ? 0.1 : th.step}
            min={alt ? Math.floor(toDisplay("alt", th.min, u)) : th.min}
            max={alt ? Math.ceil(toDisplay("alt", th.max, u)) : th.max}
            placeholder={it.check === "battV" ? t("preflight.auto") : String(alt ? +toDisplay("alt", th.def, u).toFixed(1) : th.def)}
            value={it.threshold === undefined ? "" : alt ? +toDisplay("alt", it.threshold, u).toFixed(1) : it.threshold}
            title={t(`preflight.thresholdHelp.${it.check}`)}
            onChange={(e) => onChange({ threshold: e.target.value === "" ? undefined : alt ? fromDisplay("alt", Number(e.target.value), u) : Number(e.target.value) })}
          />
          <span className="text-[10px] text-dim w-3">{alt ? unitOf("alt", u) : th.unit}</span>
        </>
      )}
      <button className="btn btn-ghost h-6 w-6 p-0 text-dim hover:text-bad" title={t("preflight.remove")} onClick={onRemove}>
        <X size={12} />
      </button>
    </div>
  );
}

/** Shown under the arm slider when the checklist has open items. Arming stays one click away. */
export function ArmPrompt({ onArm }: { onArm: () => void }) {
  const { t } = useTranslation();
  const c = useChecklist();
  const set = usePreflight((p) => p.set);
  const openDrawer = useApp((s) => s.set);
  return (
    <div className="mt-1.5 rounded-md border border-warn/50 bg-warn/10 p-2">
      <div className="text-[12px] font-semibold text-warn">{t("preflight.armPrompt.title", { count: c.failing.length })}</div>
      <div className="text-[11px] text-muted mt-0.5 line-clamp-3">{c.failing.join(" · ")}</div>
      <div className="flex gap-1.5 mt-2">
        <button
          className="btn flex-1"
          onClick={() => {
            set({ armPrompt: false });
            openDrawer({ drawer: "preflight" });
          }}
        >
          {t("preflight.armPrompt.open")}
        </button>
        <button
          className="btn btn-danger flex-1"
          onClick={() => {
            set({ armPrompt: false });
            onArm();
          }}
        >
          {t("preflight.armPrompt.armAnyway")}
        </button>
        <button className="btn btn-ghost h-7 w-7 p-0" title={t("common.close")} onClick={() => set({ armPrompt: false })}>
          <X size={12} />
        </button>
      </div>
    </div>
  );
}
