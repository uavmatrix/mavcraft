// Warning rules: the user's own warnings on any value ("when RPM > 5000 for
// 2 s, say 'RPM high'"). A compact list; a rule opens in place to edit it.
import { useEffect, useState } from "react";
import { Fold } from "../Fold";
import { useTranslation } from "react-i18next";
import { BellRing, ChevronDown, ChevronRight, MessageSquare, Plane, Play, Plus, Trash2, Volume2 } from "lucide-react";
import { FieldPicker } from "../FieldPicker";
import { NumField } from "./NumField";
import { field, fieldLabel, fmtValue, isMav } from "../../lib/fields";
import { useFleet, vehicleName } from "../../lib/fleet";
import { live } from "../../lib/store";
import { fromDisplay, useUnits } from "../../lib/units";
import { beep, say } from "../../lib/speech";
import { CMPS, CMP_SIGN, newRule, normalizeRules, SEVERITIES, useWarnRules, type RuleVehicle, type WarnRule } from "../../lib/warnRules";
import { fleetKeys, ruleText, thresholdShown } from "../../lib/warnRulesBridge";

const REPEATS = [0, 10, 30, 60, 120, 300];
const SEV_DOT = { info: "bg-sky-400", warn: "bg-warn", crit: "bg-bad" } as const;

function useRules() {
  const raw = useWarnRules((s) => s.rules);
  const set = useWarnRules((s) => s.set);
  const rules = normalizeRules(raw);
  const update = (id: string, p: Partial<WarnRule>) => set({ rules: rules.map((r) => (r.id === id ? { ...r, ...p } : r)) });
  const remove = (id: string) => set({ rules: rules.filter((r) => r.id !== id) });
  const add = (r: WarnRule) => set({ rules: [...rules, r] });
  return { rules, update, remove, add };
}

/** The live value of a rule's field on the active vehicle, twice a second. */
function useLiveValue(key: string): number {
  const [v, setV] = useState(NaN);
  useEffect(() => {
    const read = () => setV(live.t ? field(key).get(live.t) : NaN);
    read();
    const id = setInterval(read, 500);
    return () => clearInterval(id);
  }, [key]);
  return v;
}

function Chip({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      onClick={onClick}
      className={`h-6 px-2 rounded-md border text-xs ${on ? "border-primary/70 bg-primary/15 text-fg" : "border-line text-dim hover:bg-raised"}`}
    >
      {children}
    </button>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[76px_1fr] items-center gap-2 min-h-7">
      <span className="text-[11px] text-dim">{label}</span>
      <div className="flex items-center gap-1 min-w-0 flex-wrap">{children}</div>
    </div>
  );
}

function RuleEditor({ r, update }: { r: WarnRule; update: (p: Partial<WarnRule>) => void }) {
  const { t } = useTranslation();
  useUnits();
  const vehicles = useFleet((f) => f.vehicles);
  const f = field(r.key);
  const now = useLiveValue(r.key);
  const digits = f.decimals < 0 ? 3 : Math.max(f.decimals, 1);
  const onlyActive = r.vehicle !== "active" && (isMav(r.key) || !fleetKeys().includes(r.key));
  const vehicleValue = typeof r.vehicle === "number" ? String(r.vehicle) : r.vehicle;
  const ids = [...new Set([...vehicles.map((v) => v.sysid), ...(typeof r.vehicle === "number" ? [r.vehicle] : [])])].sort((a, b) => a - b);
  return (
    <div className="px-3 pb-2.5 pt-1 flex flex-col gap-1 bg-raised/30 border-b border-line/60">
      <Line label={t("warnRules.value")}>
        <FieldPicker value={r.key} className="flex-1" onChange={(key) => update({ key })} />
      </Line>
      <Line label={t("warnRules.when")}>
        <select className="input h-6 w-14 text-xs" value={r.cmp} aria-label={t("warnRules.comparison")} onChange={(e) => update({ cmp: e.target.value as WarnRule["cmp"] })}>
          {CMPS.map((c) => (
            <option key={c} value={c} title={t(`warnRules.cmp.${c}`)}>
              {CMP_SIGN[c]}
            </option>
          ))}
        </select>
        <NumField value={thresholdShown(r)} digits={digits} step={f.decimals === 0 ? 1 : 0.1} min={-1e9} unit={f.unit} onCommit={(v) => update({ value: f.dim ? fromDisplay(f.dim, v) : v })} />
      </Line>
      <div className="ps-[84px] -mt-1 text-[10.5px] text-dim num">{t("warnRules.now", { value: `${fmtValue(now, f.decimals)}${f.unit ? ` ${f.unit}` : ""}` })}</div>
      <Line label={t("warnRules.holdFor")}>
        <NumField value={r.holdS} digits={1} step={0.5} max={600} unit={t("alerts.seconds")} onCommit={(holdS) => update({ holdS })} />
      </Line>
      <Line label={t("warnRules.say")}>
        <input className="input h-6 text-xs flex-1 min-w-0" value={r.text} placeholder={ruleText({ ...r, text: "" })} onChange={(e) => update({ text: e.target.value })} />
      </Line>
      <Line label={t("warnRules.severity")}>
        <div className="seg">
          {SEVERITIES.map((s) => (
            <button key={s} data-on={r.severity === s} onClick={() => update({ severity: s })}>
              {t(`warnRules.sev.${s}`)}
            </button>
          ))}
        </div>
      </Line>
      <Line label={t("warnRules.actions")}>
        <Chip on={r.speak} onClick={() => update({ speak: !r.speak })}>
          {t("warnRules.speak")}
        </Chip>
        <Chip on={r.tone} onClick={() => update({ tone: !r.tone })} title={r.severity === "info" ? t("warnRules.toneInfo") : undefined}>
          {t("warnRules.tone")}
        </Chip>
        <Chip on={r.message} onClick={() => update({ message: !r.message })}>
          {t("warnRules.message")}
        </Chip>
      </Line>
      <Line label={t("warnRules.vehicle")}>
        <select
          className="input h-6 text-xs flex-1 min-w-0"
          value={vehicleValue}
          onChange={(e) => {
            const v = e.target.value;
            update({ vehicle: (v === "active" || v === "all" ? v : Number(v)) as RuleVehicle });
          }}
        >
          <option value="active">{t("warnRules.vehActive")}</option>
          <option value="all">{t("warnRules.vehAll")}</option>
          {ids.map((id) => (
            <option key={id} value={String(id)}>
              {t("warnRules.vehOnly", { name: vehicleName(id) })}
            </option>
          ))}
        </select>
      </Line>
      {onlyActive && <p className="ps-[84px] text-[10.5px] text-warn">{t("warnRules.onlyActiveHelp")}</p>}
      <Line label={t("warnRules.repeat")}>
        <select className="input h-6 text-xs w-32" value={r.repeatS} onChange={(e) => update({ repeatS: Number(e.target.value) })}>
          {[...new Set([...REPEATS, r.repeatS])].map((s) => (
            <option key={s} value={s}>
              {s === 0 ? t("warnRules.once") : t("warnRules.every", { s })}
            </option>
          ))}
        </select>
      </Line>
      <Line label={t("warnRules.armed")}>
        <div className="seg">
          <button data-on={!r.armedOnly} onClick={() => update({ armedOnly: false })}>
            {t("warnRules.always")}
          </button>
          <button data-on={r.armedOnly} onClick={() => update({ armedOnly: true })}>
            {t("warnRules.armedOnly")}
          </button>
        </div>
      </Line>
      <div className="flex justify-end pt-1">
        <button
          className="btn h-6 text-xs"
          onClick={() => {
            if (r.tone && r.severity !== "info") beep(r.severity);
            say(ruleText(r), true);
          }}
        >
          <Play size={12} /> {t("warnRules.test")}
        </button>
      </div>
    </div>
  );
}

export function WarnRulesSection() {
  const { t } = useTranslation();
  useUnits();
  const { rules, update, remove, add } = useRules();
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Fold id="warnRules" title={t("warnRules.title")} summary={t("fold.rules", { count: rules.length })}>
      <p className="px-3 pb-1.5 text-[10.5px] text-dim">{t("warnRules.help")}</p>
      {rules.length === 0 && <p className="px-3 pb-1 text-xs text-muted">{t("warnRules.empty")}</p>}
      {rules.map((r) => {
        const isOpen = open === r.id;
        const f = field(r.key);
        return (
          <div key={r.id} data-rule={r.id}>
            <div className={`flex items-center gap-2 px-3 h-8 border-b border-line/60 ${r.on ? "" : "opacity-55"}`}>
              <input type="checkbox" className="accent-(--primary)" checked={r.on} aria-label={t("warnRules.enabled")} onChange={(e) => update(r.id, { on: e.target.checked })} />
              <button className="flex items-center gap-1.5 flex-1 min-w-0 text-start" onClick={() => setOpen(isOpen ? null : r.id)} aria-expanded={isOpen}>
                {isOpen ? <ChevronDown size={12} className="text-dim shrink-0" /> : <ChevronRight size={12} className="text-dim shrink-0" />}
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${SEV_DOT[r.severity]}`} />
                <span className="text-xs truncate">
                  <span className={isMav(r.key) ? "num" : ""}>{fieldLabel(t, r.key)}</span>{" "}
                  <span className="num text-muted">
                    {CMP_SIGN[r.cmp]} {fmtValue(thresholdShown(r), f.decimals)}
                    {f.unit ? ` ${f.unit}` : ""}
                  </span>
                  {r.holdS > 0 && <span className="text-dim"> · {t("warnRules.forShort", { s: r.holdS })}</span>}
                </span>
              </button>
              <span className="flex items-center gap-1 text-dim shrink-0" aria-hidden>
                {r.speak && <Volume2 size={11} />}
                {r.tone && r.severity !== "info" && <BellRing size={11} />}
                {r.message && <MessageSquare size={11} />}
                {r.armedOnly && <Plane size={11} />}
              </span>
              <button className="text-dim hover:text-bad shrink-0" title={t("warnRules.delete")} aria-label={t("warnRules.delete")} onClick={() => remove(r.id)}>
                <Trash2 size={13} />
              </button>
            </div>
            {isOpen && <RuleEditor r={r} update={(p) => update(r.id, p)} />}
          </div>
        );
      })}
      <div className="px-3 py-2">
        <button
          className="btn w-full"
          onClick={() => {
            const key = "battery_current";
            const r = newRule({ key, value: 60 });
            add(r);
            setOpen(r.id);
          }}
        >
          <Plus size={13} /> {t("warnRules.add")}
        </button>
      </div>
    </Fold>
  );
}
