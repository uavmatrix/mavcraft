// The AI assistant drawer (right rail): Chat and Settings tabs. It opens on
// Settings until a provider is ready, so the rail tab is always there. Ask about parameters, settings and
// messages; answers can carry suggestion cards. A parameter card's button
// stages the value in the Params page, where the page's own Write button is
// the only way it reaches the vehicle. The assistant itself never sends
// anything to the flight controller (lib/ai).
import { pluginManifest, pluginName } from "../lib/plugins";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Check, Copy, ExternalLink, LayoutGrid, Eye, Loader2, Map as MapIcon, RotateCcw, Search, Send, ShieldCheck, SlidersHorizontal, Sparkles, Square, TriangleAlert, Settings2 } from "lucide-react";
import { ask, clearChat, stopAsking, useChat, type ChatItem } from "../lib/ai/agent";
import { addToFly, type AddResult, applySetting, openPage, openSetting, putInPlan, settingMark, showSettingRow, stageInParams, undoSetting, useApplied, useSettingMarks, type PutResult } from "../lib/ai/apply";
import { fmtDuration } from "../lib/mission";
import { fmtDist } from "../lib/units";
import { vehicleKey } from "../lib/ai/context";
import { loadKeyState, modelOf, ready, useAiKeys, useAiPrefs, useAiTab } from "../lib/ai/settings";
import { AiSection } from "./settings/AiSection";
import { useApp } from "../lib/store";
import type { Proposal } from "../lib/ai/tools";
import { Markdown } from "./Markdown";
import { usePanelRequest } from "../lib/panelRequest";
import { isPhone } from "../lib/platform";
import { fleetDirectory, showVehicle } from "../lib/fleetDirectory";

export function AssistantDrawer() {
  const { t } = useTranslation();
  const prefs = useAiPrefs();
  const keys = useAiKeys((s) => s.saved);
  const picked = useAiTab((s) => s.tab);
  useEffect(() => void loadKeyState(prefs.provider), [prefs.provider]);
  const ok = prefs.enabled && ready(prefs, keys);
  // Shown Settings because it isn't ready yet: keep Settings while the user
  // fills it in. Typing a model name can make it ready after one letter, and
  // jumping to Chat then would take the rest of the name.
  useEffect(() => {
    if (picked === null && !ok) useAiTab.setState({ tab: "settings" });
  }, [picked, ok]);
  // The switch was just turned on and it is ready: go to Chat. (Saving a key
  // does the same, in saveKey; a provider switch or a key state loading later
  // doesn't.)
  const wasOn = useRef(prefs.enabled);
  useEffect(() => {
    if (prefs.enabled && !wasOn.current && ok) useAiTab.setState({ tab: null });
    wasOn.current = prefs.enabled;
  }, [prefs.enabled, ok]);
  const tab = picked ?? (ok ? "chat" : "settings");
  return (
    <div className="flex flex-col h-full" data-ai-tab={tab}>
      <div className="flex px-3 pt-1.5 gap-1 border-b border-line/60" role="tablist">
        {(["chat", "settings"] as const).map((id) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            data-ai-tab-btn={id}
            className={`px-2.5 py-1.5 text-xs -mb-px border-b-2 flex items-center gap-1.5 ${tab === id ? "border-primary text-fg" : "border-transparent text-dim hover:text-fg"}`}
            onClick={() => useAiTab.setState({ tab: id })}
          >
            {id === "chat" ? <Sparkles size={12} /> : <Settings2 size={12} />}
            {t(`ai.tabs.${id}`)}
            {id === "settings" && !ok && <span className="w-1.5 h-1.5 rounded-full bg-warn" />}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0">
        {tab === "settings" ? (
          <div className="h-full overflow-y-auto">
            <AiSection />
          </div>
        ) : (
          <Chat ok={ok} />
        )}
      </div>
    </div>
  );
}

function Chat({ ok }: { ok: boolean }) {
  const { t } = useTranslation();
  const prefs = useAiPrefs();
  const items = useChat((s) => s.items);
  const busy = useChat((s) => s.busy);
  const [q, setQ] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Grow the input with its text, up to three lines, then scroll inside it.
  const fitInput = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const cs = getComputedStyle(el);
    const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.25;
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const max = line * 3 + pad;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  };
  useLayoutEffect(fitInput, [q]);
  // Re-fit when the drawer width changes, since wrapping changes the line count.
  // Only width changes trigger it, so the height we set cannot cause a loop.
  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fitInput();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ok]); // the textarea only exists once the AI is enabled
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, busy]);
  const submit = (text = q) => {
    if (!text.trim() || busy || !ok) return;
    setQ("");
    void ask(text);
  };

  if (!ok) {
    return (
      <div className="p-4 flex flex-col gap-3 text-sm" data-ai-off>
        <Sparkles size={22} className="text-primary" />
        <b>{!prefs.enabled ? t("ai.off") : prefs.provider === "custom" ? t("ai.needModel") : t("ai.needKey")}</b>
        {/* Once it is on, "turn it on and add a key" is wrong (and a custom server needs no key): the line above says what is missing. */}
        {/* Off with your own server picked: it needs an address and a model, not an API key. */}
        <p className="text-muted text-xs leading-relaxed">{t(prefs.enabled ? "ai.onlyReads" : prefs.provider === "custom" ? "ai.offHelpCustom" : "ai.offHelp")}</p>
        <button className="btn btn-primary self-start" onClick={() => useAiTab.setState({ tab: "settings" })}>
          <Settings2 size={13} />
          {t("ai.openSettings")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full" data-ai-drawer>
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60 text-[11px] text-dim">
        <span className="truncate" title={modelOf(prefs)}>
          {t(`ai.providers.${prefs.provider}`)} · <span className="num">{modelOf(prefs)}</span>
        </span>
        <button className="btn btn-ghost h-6 px-1.5 ms-auto text-[11px]" disabled={!items.length} onClick={clearChat} title={t("ai.clear")}>
          <RotateCcw size={12} />
          {t("ai.clear")}
        </button>
      </div>
      <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-3 flex flex-col gap-3">
        {!items.length && (
          <div className="flex flex-col gap-1.5" data-ai-examples>
            {(["crash", "three", "vibe", "one", "two", "six"] as const).map((k) => (
              <button key={k} className="text-start text-xs text-muted border border-line rounded-lg px-2.5 py-1.5 hover:text-fg hover:bg-raised" onClick={() => submit(t(`ai.examples.${k}`))}>
                {t(`ai.examples.${k}`)}
              </button>
            ))}
          </div>
        )}
        {items.map((it) => (it.role === "user" ? <UserBubble key={it.id} text={it.text} /> : <Answer key={it.id} item={it} />))}
        {busy && (
          <div className="flex items-center gap-2 text-xs text-dim" data-ai-busy>
            <Loader2 size={13} className="animate-spin" />
            {t("ai.thinking")}
          </div>
        )}
      </div>
      <div className="border-t border-line p-2.5 flex flex-col gap-2">
        <div className="flex items-end gap-1.5 rounded-lg border border-line bg-bg px-2 py-1.5 focus-within:border-primary/60">
          <textarea
            ref={inputRef}
            className="flex-1 bg-transparent resize-none outline-none text-sm leading-5 min-h-[20px]"
            rows={1}
            placeholder={t("ai.placeholder")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            data-ai-input
          />
          {busy ? (
            <button className="btn btn-ghost h-7 w-7 p-0" title={t("ai.stop")} aria-label={t("ai.stop")} onClick={stopAsking}>
              <Square size={13} />
            </button>
          ) : (
            <button className="btn btn-ghost h-7 w-7 p-0 text-primary" title={t("ai.send")} aria-label={t("ai.send")} disabled={!q.trim()} onClick={() => submit()}>
              <Send size={14} />
            </button>
          )}
        </div>
        <div className="flex items-start gap-1.5 text-[10.5px] text-dim leading-snug" data-ai-guard>
          <ShieldCheck size={12} className="text-ok shrink-0 mt-px" />
          {t("ai.guard")}
        </div>
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="group self-end max-w-[85%] flex items-center gap-1">
      <CopyButton text={text} />
      <div className="min-w-0 rounded-[10px_10px_2px_10px] border border-line bg-raised px-2.5 py-1.5 text-sm whitespace-pre-wrap">{text}</div>
    </div>
  );
}

// Copies a message's text (the markdown source for answers). Hidden until the
// message is hovered or the button is focused; always shown on touch screens.
function CopyButton({ text, className = "" }: { text: string; className?: string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`btn btn-ghost h-6 w-6 p-0 shrink-0 text-dim hover:text-fg opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity ${className}`}
      title={done ? t("ai.copied") : t("ai.copy")}
      aria-label={done ? t("ai.copied") : t("ai.copy")}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setDone(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setDone(false), 1500);
          })
          .catch(() => {});
      }}
      data-ai-copy
    >
      {done ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
    </button>
  );
}

function Answer({ item }: { item: ChatItem }) {
  const { t } = useTranslation();
  const params = item.proposals.filter((p) => p.kind === "param");
  return (
    <div className="flex flex-col gap-2" data-ai-answer>
      {item.looked.length > 0 && (
        <div className="flex items-center gap-1.5 text-[10.5px] text-dim num">
          <Search size={11} />
          {t("ai.looked")}: {item.looked.join(" · ")}
        </div>
      )}
      {item.text && (
        <div className="group flex items-start gap-1">
          <div className="min-w-0 flex-1 text-sm leading-relaxed text-fg/90">
            <Markdown text={item.text} />
          </div>
          <CopyButton text={item.text} />
        </div>
      )}
      {item.error && (
        <div className="text-xs rounded-md border border-bad/40 bg-bad/10 text-bad px-2.5 py-1.5" data-ai-error>
          {t(item.error.key)}
          {item.error.detail && <small className="block text-[10.5px] text-dim mt-0.5 break-words">{item.error.detail}</small>}
        </div>
      )}
      {params.length > 0 && <ParamCard proposals={params as Extract<Proposal, { kind: "param" }>[]} />}
      {item.proposals.map((p, i) =>
        p.kind === "setting" ? (
          <SettingCard key={i} p={p} />
        ) : p.kind === "open" ? (
          <OpenCard key={i} p={p} />
        ) : p.kind === "page" ? (
          <PageCard key={i} p={p} />
        ) : p.kind === "vehicle" ? (
          <VehicleCard key={i} p={p} />
        ) : p.kind === "mission" ? (
          <MissionCard key={i} p={p} />
        ) : p.kind === "button" ? (
          <ButtonCard key={i} p={p} />
        ) : null,
      )}
    </div>
  );
}

function ParamCard({ proposals }: { proposals: Extract<Proposal, { kind: "param" }>[] }) {
  const { t } = useTranslation();
  const [staged, setStaged] = useState(false);
  const [gone, setGone] = useState(false);
  // Checked against one vehicle: it can't be staged once another is shown.
  const here = useApp((s) => vehicleKey(s));
  const sameVehicle = proposals.every((p) => p.vehicle === here);
  if (gone) return null;
  const warnings = [...new Set(proposals.flatMap((p) => p.warnings))];
  return (
    <div className="rounded-[9px] border border-primary/45 bg-primary/5 overflow-hidden" data-ai-card="param">
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-primary/25 text-[10.5px] font-semibold tracking-[.06em] uppercase text-primary">
        <SlidersHorizontal size={12} />
        {t("ai.card.param")}
      </div>
      {proposals.map((p) => (
        <div key={p.name} className="px-2.5 py-1.5 border-b border-primary/15 last:border-b-0">
          <div className="flex items-center gap-2">
            <span className="num font-semibold text-[12.5px]">{p.name}</span>
            <span className="ms-auto flex items-center gap-1.5 num text-[12px]">
              <span className="text-dim line-through">{fmt(p.from, p.fromLabel)}</span>
              <ArrowRight size={12} />
              <span className="rounded border border-ok/50 bg-ok/15 px-1">{fmt(p.to, p.toLabel)}</span>
            </span>
          </div>
          <div className="text-[11px] text-dim mt-0.5">{[p.desc, p.unit, p.reboot ? t("ai.card.reboot") : null].filter(Boolean).join(" · ")}</div>
          {p.why && <div className="text-[11.5px] text-muted mt-0.5">{p.why}</div>}
        </div>
      ))}
      {warnings.map((w) => (
        <div key={w} className="flex gap-1.5 px-2.5 py-1.5 bg-warn/8 border-t border-warn/25 text-warn text-[11.5px] leading-snug">
          <TriangleAlert size={13} className="shrink-0 mt-px" />
          {t(`ai.warn.${w}`, { defaultValue: w })}
        </div>
      ))}
      <div className="flex items-center gap-1.5 px-2.5 py-2 border-t border-primary/20">
        <button
          className={`btn h-7 px-2 text-xs ${staged ? "" : "btn-primary"}`}
          disabled={!sameVehicle}
          onClick={() => {
            if (stageInParams(proposals)) setStaged(true);
          }}
          data-ai-stage
        >
          {staged ? <Check size={12} /> : <ExternalLink size={12} />}
          {staged ? t("ai.card.staged") : proposals.length > 1 ? t("ai.card.stageAll", { count: proposals.length }) : t("ai.card.stage")}
        </button>
        {!staged && (
          <button className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setGone(true)}>
            {t("ai.card.dismiss")}
          </button>
        )}
        <span className="ms-auto text-[10.5px] text-dim" data-ai-other-vehicle={sameVehicle ? undefined : ""}>
          {sameVehicle ? t("ai.card.youWrite") : t("ai.card.otherVehicle")}
        </span>
      </div>
    </div>
  );
}

function SettingCard({ p }: { p: Extract<Proposal, { kind: "setting" }> }) {
  const { t } = useTranslation();
  const state = useSettingMarks((m) => settingMark(m.marks, p)) ?? (p.applied ? "applied" : null);
  const [since, setSince] = useState(false);
  const applied = state === "applied";
  return (
    <div className="rounded-[9px] border border-line bg-raised/40 px-2.5 py-2 flex flex-col gap-1" data-ai-card="setting" data-ai-setting={p.id} data-state={state ?? "pending"}>
      <div className="text-[10.5px] font-semibold tracking-[.06em] uppercase text-dim">{t("ai.card.setting")}</div>
      <div className="flex items-center gap-2 text-[12px]">
        <span className="font-semibold truncate">{p.label}</span>
        <span className="ms-auto text-dim line-through whitespace-nowrap">{p.fromLabel}</span>
        <ArrowRight size={12} className="shrink-0" />
        <span className="rounded border border-ok/50 bg-ok/15 px-1 whitespace-nowrap">{p.toLabel}</span>
      </div>
      <div className="text-[10.5px] text-dim">{p.where}</div>
      {p.why && <div className="text-[11.5px] text-muted">{p.why}</div>}
      {p.change === "apply" && !applied && <div className="text-[10.5px] text-warn">{t("ai.card.confirmAlarm")}</div>}
      {since && <div className="text-[10.5px] text-dim">{t("ai.card.changedSince")}</div>}
      <div className="flex items-center gap-1.5 pt-1">
        {applied ? (
          <>
            <span className="inline-flex items-center gap-1 text-xs text-ok" data-ai-changed="">
              <Check size={12} />
              {t("ai.card.changed")}
            </span>
            <button className="btn h-7 px-2 text-xs" onClick={() => setSince(undoSetting(p) === "changed")} data-ai-undo="">
              <RotateCcw size={12} />
              {t("ai.card.undo")}
            </button>
          </>
        ) : (
          <>
            {state === "undone" && <span className="text-xs text-dim">{t("ai.card.undone")}</span>}
            <button className="btn h-7 px-2 text-xs btn-primary" onClick={() => setSince(!applySetting(p))} data-ai-apply="">
              {t("ai.card.apply")}
            </button>
          </>
        )}
        {p.drawer && (
          <button className="btn btn-ghost h-7 px-2 text-xs ms-auto" onClick={() => showSettingRow(p)}>
            <ExternalLink size={12} />
            {t("ai.card.show")}
          </button>
        )}
      </div>
    </div>
  );
}

function OpenCard({ p }: { p: Extract<Proposal, { kind: "open" }> }) {
  const { t } = useTranslation();
  return (
    <button className="self-start btn h-7 px-2 text-xs" onClick={() => openSetting(p)} data-ai-card="open">
      <ExternalLink size={12} />
      {t("ai.card.openDrawer", { drawer: p.plugin ? `${t("nav.plugins")} › ${pluginName(pluginManifest(p.plugin)) || p.plugin}` : t(`drawer.${p.drawer}`) })} › {p.label}
    </button>
  );
}

/** Show another connected drone (the HUD, Setup, Parameters and Tools follow it), as a click in the Fleet panel does. */
function VehicleCard({ p }: { p: Extract<Proposal, { kind: "vehicle" }> }) {
  const { t } = useTranslation();
  const shownId = useApp((s) => s.t?.sysid);
  const [failed, setFailed] = useState(false);
  // The same drone on the same link: never another drone that took its system id since.
  const same = () => fleetDirectory().vehicles.some((v) => v.sysid === p.sysid && v.link === p.link);
  const shownNow = shownId === p.sysid && same();
  return (
    <div className="flex flex-col gap-0.5 self-start">
      <button
        className="btn h-7 px-2 text-xs"
        disabled={shownNow}
        onClick={() => {
          if (!same()) return setFailed(true);
          setFailed(false);
          void showVehicle(p.sysid).then((ok) => setFailed(!ok));
        }}
        data-ai-card="vehicle"
      >
        {shownNow ? <Check size={12} /> : <Eye size={12} />}
        {shownNow ? t("ai.card.vehicleShown", { name: p.name }) : t("ai.card.showVehicle", { name: p.name })}
      </button>
      {failed && !shownNow && <small className="text-[10.5px] text-warn">{t("ai.card.vehicleGone", { name: p.name })}</small>}
    </div>
  );
}

function PageCard({ p }: { p: Extract<Proposal, { kind: "page" }> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-col gap-0.5 self-start">
      <button className="btn h-7 px-2 text-xs" onClick={() => setBusy(!openPage(p))} data-ai-card="page">
        <ExternalLink size={12} />
        {t("ai.card.openPage", { where: p.where })}
      </button>
      {busy && <small className="text-[10.5px] text-warn">{t("ai.card.calRunning")}</small>}
    </div>
  );
}

function MissionCard({ p }: { p: Extract<Proposal, { kind: "mission" }> }) {
  const { t } = useTranslation();
  const done = useApplied((a) => a.done.includes(p));
  const [refused, setRefused] = useState<Exclude<PutResult, "ok" | "done"> | null>(null);
  const [gone, setGone] = useState(false);
  if (gone) return null;
  const d = p.draft;
  const sm = d.summary;
  const facts = [
    t("ai.mission.rows", { count: d.added }),
    sm.distance_m !== null ? fmtDist(sm.distance_m) : null,
    sm.time_s !== null ? fmtDuration(sm.time_s) : null,
    sm.max_alt_m !== null ? t("ai.mission.maxAlt", { alt: sm.max_alt_m }) : null,
    sm.photos ? t("ai.mission.photos", { count: sm.photos }) : null,
    sm.servo?.length ? t("ai.mission.servo", { count: sm.servo.length }) : null,
  ].filter(Boolean);
  const air = p.airspace;
  return (
    <div className="rounded-[9px] border border-primary/45 bg-primary/5 overflow-hidden" data-ai-card="mission">
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-primary/25 text-[10.5px] font-semibold tracking-[.06em] uppercase text-primary">
        <MapIcon size={12} />
        {t(d.survey ? "ai.mission.titleSurvey" : "ai.mission.title")}
      </div>
      <div className="px-2.5 py-1.5 flex flex-col gap-1">
        <div className="num text-[12px]">{facts.join(" · ")}</div>
        {sm.survey && (
          <div className="num text-[11px] text-dim">
            {t("ai.mission.survey", {
              lanes: sm.survey.lanes,
              spacing: sm.survey.lane_spacing_m,
              every: sm.survey.photo_every_m,
              speed: sm.survey.speed_ms,
            })}
          </div>
        )}
        {sm.servo?.map((x, i) => (
          <div key={i} className="num text-[11px] text-dim">
            {t("ai.mission.servoAt", { n: x.channel, pwm: x.pwm, row: x.after_wp })}
          </div>
        ))}
        {p.why && <div className="text-[11.5px] text-muted">{p.why}</div>}
      </div>
      {[
        ...d.warnings.map((w) => t(`ai.mission.warn.${w}`, { defaultValue: w })),
        ...(air?.checked ? [] : [t("ai.mission.notChecked")]),
        ...(air?.conflicts.map((c) => t("ai.mission.airspace", { what: c })) ?? []),
        ...(air?.near.map((n) => t("ai.mission.airport", { what: n })) ?? []),
      ].map((w) => (
        <div key={w} className="flex gap-1.5 px-2.5 py-1.5 bg-warn/8 border-t border-warn/25 text-warn text-[11.5px] leading-snug">
          <TriangleAlert size={13} className="shrink-0 mt-px" />
          {w}
        </div>
      ))}
      <div className="flex items-center gap-1.5 px-2.5 py-2 border-t border-primary/20">
        <button
          className={`btn h-7 px-2 text-xs whitespace-nowrap ${done ? "" : "btn-primary"}`}
          disabled={done}
          onClick={() => {
            const r = putInPlan(p);
            setRefused(r === "stale" || r === "otherVehicle" ? r : null);
          }}
          data-ai-put-plan
        >
          {done ? <Check size={12} /> : <MapIcon size={12} />}
          {done ? t("ai.mission.put") : d.replace ? t("ai.mission.replace") : t("ai.mission.add")}
        </button>
        {!done && (
          <button className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setGone(true)}>
            {t("ai.card.dismiss")}
          </button>
        )}
        <span className={`ms-auto text-[10.5px] ${refused ? "text-warn" : "text-dim"}`} data-ai-refused={refused ?? undefined}>
          {refused ? t(`ai.mission.${refused}`) : t("ai.mission.youWrite")}
        </span>
      </div>
    </div>
  );
}

function ButtonCard({ p }: { p: Extract<Proposal, { kind: "button" }> }) {
  const { t } = useTranslation();
  // Added only once the Fly view has really made it.
  const done = usePanelRequest((r) => r.added.includes(p));
  const [refused, setRefused] = useState<Exclude<AddResult, "ok"> | null>(null);
  const [gone, setGone] = useState(false);
  if (gone) return null;
  const b = p.button;
  return (
    <div className="rounded-[9px] border border-primary/45 bg-primary/5 overflow-hidden" data-ai-card="button">
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-primary/25 text-[10.5px] font-semibold tracking-[.06em] uppercase text-primary">
        <LayoutGrid size={12} />
        {t(done ? "ai.button.titleAdded" : "ai.button.title")}
      </div>
      <div className="px-2.5 py-1.5 flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="rounded-md border border-line bg-raised px-2.5 py-1 text-[12.5px] font-semibold">{b.label}</span>
          <span className="text-[11px] text-dim">{p.into ? t("ai.button.into", { panel: p.into.title || t("ai.button.untitled") }) : p.title ? t("ai.button.newPanelNamed", { title: p.title }) : t("ai.button.newPanel")}</span>
        </div>
        {p.does.map((d) => (
          <div key={d} className="num text-[12px]">
            {d}
          </div>
        ))}
        <div className="text-[11px] text-dim">
          {t(`ai.button.confirm.${b.confirm ?? "none"}`)} · {t("ai.button.confirmNote")}
        </div>
        {p.why && <div className="text-[11.5px] text-muted">{p.why}</div>}
      </div>
      {p.warnings.map((w) => (
        <div key={w} className="flex gap-1.5 px-2.5 py-1.5 bg-warn/8 border-t border-warn/25 text-warn text-[11.5px] leading-snug">
          <TriangleAlert size={13} className="shrink-0 mt-px" />
          {t(`ai.button.warn.${w}`, { defaultValue: w })}
        </div>
      ))}
      <div className="flex items-center gap-1.5 px-2.5 py-2 border-t border-primary/20">
        <button
          className={`btn h-7 px-2 text-xs whitespace-nowrap ${done ? "" : "btn-primary"}`}
          disabled={done}
          onClick={() => {
            const r = addToFly(p, isPhone);
            setRefused(r === "ok" ? null : r);
          }}
          data-ai-add-button
        >
          {done ? <Check size={12} /> : <LayoutGrid size={12} />}
          {done ? t("ai.button.added") : t("ai.button.add")}
        </button>
        {!done && (
          <button className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setGone(true)}>
            {t("ai.card.dismiss")}
          </button>
        )}
        <span className={`ms-auto text-[10.5px] ${refused ? "text-warn" : "text-dim"}`}>{refused ? t(`ai.button.refused.${refused}`) : done ? t("ai.button.check") : t("ai.button.youPress")}</span>
      </div>
    </div>
  );
}

function fmt(v: number | null, label?: string): string {
  if (v === null) return "—";
  const n = Number.isInteger(v) ? String(v) : String(+v.toPrecision(7));
  return label && label !== n ? `${n} · ${label}` : n;
}
