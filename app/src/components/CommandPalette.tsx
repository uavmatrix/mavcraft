// ⌘K: one search box for views, drawers, actions, flight modes and parameters.
import { stopAll, useFleet } from "../lib/fleet";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { core } from "../lib/core";
import { useAlerts } from "../lib/alerts";
import { stopSpeaking } from "../lib/speech";
import { run } from "../lib/actions";
import { guard, guardLinkChange } from "../lib/safety";
import { startDemoMode, startSim, stopDemoMode } from "../lib/demo";
import { addVideoTile, availableCameras, openAddCamera } from "../lib/video";
import { openCockpit } from "../lib/gadgetBoard";
import { PRESETS, addGadget } from "./Gadgets";
import { addBookmark, openReplay } from "../lib/logs";
import { shouldArmNow } from "../lib/preflight";
import { useApp, type DrawerId, type View } from "../lib/store";
import { openSetup, SETUP_PAGES } from "../views/SetupView";
import { goView } from "../lib/calCancel";
import { openTools, setAutoLogs, TOOLS_PAGES, tools, useTools } from "../lib/tools";
import { joyEnable, joy, useJoy } from "../lib/joystick";

interface Item {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
}

export function scoreItem(query: string, text: string): number {
  // Every query word must prefix-match some word in the text (so "fs batt" finds battery failsafe).
  const words = text.toLowerCase().split(/[\s_·/.-]+/).filter(Boolean);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  let score = 0;
  for (const term of terms) {
    const i = words.findIndex((w) => w.startsWith(term));
    if (i >= 0) {
      score += 10 - Math.min(i, 9);
      continue;
    }
    if (text.toLowerCase().includes(term)) {
      score += 1;
      continue;
    }
    return 0;
  }
  return score;
}

export function CommandPalette() {
  const { t } = useTranslation();
  const s = useApp();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const close = () => {
    s.set({ paletteOpen: false });
    setQ("");
    setSel(0);
  };

  const items = useMemo<Item[]>(() => {
    if (!s.paletteOpen) return [];
    const out: Item[] = [];
    const go = (view: View) => () => void goView(view);
    const drawer = (d: DrawerId) => () => s.showDrawer(d);
    (["fly", "plan", "setup", "params", "tools"] as View[]).forEach((v) =>
      out.push({ id: `view.${v}`, group: t("palette.go"), label: t(`nav.${v}`), run: go(v) }),
    );
    (["vehicle", "outputs", "preflight", "safety", "alerts", "video", "link", "map", "status", "logs", "app", "help"] as DrawerId[]).forEach((d) =>
      out.push({ id: `drawer.${d}`, group: t("palette.settings"), label: t(`drawer.${d}`), keywords: t(`palette.kw.${d}`), run: drawer(d) }),
    );
    out.push(
      { id: "fs", group: t("palette.settings"), label: t("palette.failsafe"), keywords: "fs failsafe battery batt radio rc gcs rtl fence", run: drawer("safety") },
      { id: "arm", group: t("palette.actions"), label: t("actions.arm"), run: () => (shouldArmNow() ? void guard({ kind: "arm" }, () => run(core.arm(true), "actions.armed")) : s.set({ drawer: "vehicle" })) },
      { id: "disarm", group: t("palette.actions"), label: t("actions.disarm"), run: () => void guard({ kind: "disarm" }, () => run(core.arm(false), "actions.disarmed")) },
      { id: "takeoff", group: t("palette.actions"), label: t("actions.takeoff", { alt: s.settings.takeoffAlt }), run: () => void guard({ kind: "takeoff", alt: s.settings.takeoffAlt }, () => run(core.takeoff(s.settings.takeoffAlt))) },
      { id: "rtl", group: t("palette.actions"), label: t("actions.rtl"), keywords: "rtl return home", run: () => run(core.rtl()) },
      { id: "land", group: t("palette.actions"), label: t("actions.land"), run: () => run(core.land()) },
      { id: "mission", group: t("palette.actions"), label: t("actions.startMission"), keywords: "auto", run: () => void guard({ kind: "mission" }, () => run(core.startMission())) },
      { id: "hud", group: t("palette.view"), label: t("app.keys.hud"), hint: "H", run: toggleHud },
      {
        id: "mute",
        group: t("palette.actions"),
        label: t(useAlerts.getState().speech ? "alerts.mute" : "alerts.unmute"),
        keywords: "mute unmute speech voice audio sound quiet",
        run: () => {
          const a = useAlerts.getState();
          if (a.speech) stopSpeaking();
          a.set({ speech: !a.speech });
        },
      },
      ...PRESETS.map((g) => ({
        id: `gadget.${g.kind}.${g.field}`,
        group: t("palette.view"),
        label: t("gadget.paletteAdd", { what: t(`field.${g.field}`), kind: t(`gadget.kind.${g.kind}`) }),
        keywords: "gadget gauge dial widget overlay",
        run: () => addGadget(g.kind, g.field),
      })),
      ...s.settings.cockpits.map((c) => ({
        id: `cockpit.${c.id}`,
        group: t("palette.view"),
        label: t("gadget.openCockpitNamed", { name: c.name }),
        keywords: "cockpit gadget board window template",
        run: () => void openCockpit(c.id),
      })),
      { id: "camera.add", group: t("palette.view"), label: `${t("video.addCamera")}…`, keywords: "camera video stream second another tile", run: () => openAddCamera() },
      ...availableCameras().map((c) => ({
        id: `camera.${c.url}`,
        group: t("palette.view"),
        label: `${t("video.addCamera")}: ${c.url}`,
        keywords: "camera video stream second another",
        run: () => addVideoTile(c.url),
      })),
      { id: "swap", group: t("palette.view"), label: t("app.keys.swap"), hint: "V", run: swapView },
      s.demo
        ? { id: "demo-stop", group: t("palette.link"), label: t("demo.stop"), keywords: "demo sim simulator end quit", run: () => void stopDemoMode() }
        : { id: "demo-mode", group: t("palette.link"), label: t("demo.start"), keywords: "demo sim simulator tour showcase swarm adsb", run: () => void guardLinkChange(() => startDemoMode()) },
      { id: "demo", group: t("palette.link"), label: t("link.startDemo"), keywords: "sim simulator", run: () => void guardLinkChange(() => startSim(core.startDemo, "link.demoStarted")) },
      { id: "demo-px4", group: t("palette.link"), label: t("link.startDemoPx4"), keywords: "sim simulator px4", run: () => void guardLinkChange(() => startSim(core.startDemoPx4, "link.demoStarted")) },
      { id: "demo-fleet", group: t("palette.link"), label: t("fleet.demo"), keywords: "sim simulator swarm fleet multi", run: () => void guardLinkChange(() => startSim(() => core.startDemoFleet(5), "fleet.demoStarted")) },
      { id: "pair", group: t("palette.link"), label: t("pair.title"), keywords: "pair swarm fleet add vehicle", run: () => useFleet.getState().set({ pairOpen: true }) },
      { id: "stop-all", group: t("palette.link"), label: t("fleet.stopAll"), keywords: "swarm fleet hold brake stop", run: () => void stopAll() },
      { id: "disconnect", group: t("palette.link"), label: t("link.disconnect"), run: () => void guard({ kind: "disconnect" }, () => run(core.disconnect())) },
      { id: "replay", group: t("palette.logs"), label: t("logs.openFile"), keywords: "replay tlog log playback", run: () => void openReplay() },
      { id: "bookmark", group: t("palette.logs"), label: t("logs.addBookmark"), hint: "B", keywords: "bookmark mark", run: () => void addBookmark() },
      {
        id: "theme",
        group: t("palette.view"),
        label: t("palette.theme"),
        run: () => s.setSettings({ theme: s.settings.theme === "dark" ? "light" : "dark" }),
      },
    );
    for (const p of SETUP_PAGES) {
      out.push({
        id: `setup.${p}`,
        group: t("setup.title"),
        label: t(`setup.pages.${p}`),
        keywords: t(`setup.kw.${p}`),
        run: () => openSetup(p),
      });
    }
    for (const p of TOOLS_PAGES) {
      out.push({ id: `tools.${p}`, group: t("tools.title"), label: t(`tools.pages.${p}`), keywords: t(`tools.kw.${p}`), run: () => openTools(p) });
    }
    // Starting the joystick goes through the page when the vehicle is armed (it asks to confirm there).
    const joyOn = !!useJoy.getState().status?.enabled;
    out.push({
      id: "joystick.toggle",
      group: t("palette.actions"),
      label: t(joyOn ? "palette.joyOff" : "palette.joyOn"),
      keywords: "joystick gamepad controller sticks",
      run: () => {
        if (joyOn) void run(joy.disable());
        else
          void joyEnable().then((ok) => {
            if (!ok && useJoy.getState().confirmArmed) openSetup("joystick");
          });
      },
    });
    out.push({
      id: "joystick.onScreen",
      group: t("palette.view"),
      label: t(s.settings.virtualSticks ? "palette.vjoyHide" : "palette.vjoyShow"),
      keywords: "virtual on-screen joystick sticks touch thumbstick",
      run: () => s.setSettings({ virtualSticks: !s.settings.virtualSticks }),
    });
    const auto = useTools.getState().autoLogs;
    out.push(
      { id: "tools.newestLog", group: t("tools.title"), label: t("tools.palette.newestLog"), keywords: "log dataflash bin ulog download", run: () => void downloadNewestLog() },
      { id: "tools.autoLogs", group: t("tools.title"), label: t(auto ? "tools.palette.autoOff" : "tools.palette.autoOn"), keywords: "log auto download landing", run: () => void setAutoLogs(!auto) },
      { id: "tools.bootloader", group: t("tools.title"), label: t("tools.vehicle.bootloader"), keywords: "bootloader dfu flash firmware", run: () => openTools("firmware") },
      { id: "tools.safetyOff", group: t("palette.actions"), label: t("tools.vehicle.safetyOff"), keywords: "safety switch", run: () => void guard({ kind: "safetyOff" }, () => run(tools.setSafety(false), "tools.vehicle.safetyIsOff")) },
      { id: "tools.safetyOn", group: t("palette.actions"), label: t("tools.vehicle.safetyOn"), keywords: "safety switch", run: () => run(tools.setSafety(true), "tools.vehicle.safetyIsOn") },
      { id: "tools.reboot", group: t("palette.actions"), label: t("tools.vehicle.reboot"), keywords: "restart autopilot", run: () => openTools("vehicle") },
    );
    for (const m of s.modes) {
      out.push({ id: `mode.${m.name}`, group: t("palette.modes"), label: t("palette.modeTo", { mode: t(`mode.${m.name}`, { defaultValue: m.name }) }), keywords: m.name, run: () => void guard({ kind: "mode", mode: m.name }, () => run(core.setMode(m.name))) });
    }
    for (const p of Object.values(s.params)) {
      out.push({
        id: `param.${p.name}`,
        group: t("palette.params"),
        label: p.name,
        hint: String(+p.value.toPrecision(7)),
        run: () => s.set({ view: "params", paramFilter: p.name }),
      });
    }
    return out;
  }, [s.paletteOpen, s.demo, s.modes, s.params, s.settings, t]); // eslint-disable-line react-hooks/exhaustive-deps

  const results = useMemo(() => {
    if (!q.trim()) return items.filter((i) => !i.id.startsWith("param.") && !i.id.startsWith("mode.")).slice(0, 40);
    return items
      .map((i) => ({ i, sc: scoreItem(q, `${i.label} ${i.keywords ?? ""} ${i.group}`) + (i.id.startsWith("param.") ? -2 : 0) }))
      .filter((x) => x.sc > 0)
      .sort((a, b) => b.sc - a.sc)
      .slice(0, 40)
      .map((x) => x.i);
  }, [q, items]);

  useEffect(() => {
    if (s.paletteOpen) setTimeout(() => input.current?.focus(), 0);
  }, [s.paletteOpen]);

  if (!s.paletteOpen) return null;
  const choose = (i: Item | undefined) => {
    if (!i) return;
    close();
    i.run();
  };
  return (
    <div className="fixed inset-0 z-2000 bg-black/40 flex justify-center pt-[12vh]" onMouseDown={close}>
      <div className="w-[560px] max-h-[60vh] flex flex-col bg-panel border border-line rounded-xl shadow-2xl overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          className="h-11 px-4 bg-transparent outline-hidden text-[14px] border-b border-line"
          placeholder={t("palette.placeholder")}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
            if (e.key === "ArrowDown") (e.preventDefault(), setSel((x) => Math.min(x + 1, results.length - 1)));
            if (e.key === "ArrowUp") (e.preventDefault(), setSel((x) => Math.max(x - 1, 0)));
            if (e.key === "Enter") choose(results[sel]);
          }}
        />
        <div className="overflow-y-auto py-1">
          {results.length === 0 && <div className="px-4 py-3 text-sm text-dim">{t("palette.nothing")}</div>}
          {results.map((i, idx) => (
            <div
              key={i.id}
              onMouseEnter={() => setSel(idx)}
              onClick={() => choose(i)}
              className={`flex items-center gap-3 px-4 py-1.5 text-[12.5px] cursor-default ${idx === sel ? "bg-primary text-primary-fg" : ""}`}
            >
              <span className="flex-1 truncate">{i.label}</span>
              {i.hint && <span className={`num text-xs ${idx === sel ? "text-primary-fg" : "text-dim"}`}>{i.hint}</span>}
              <span className={`text-[10.5px] ${idx === sel ? "text-primary-fg/80" : "text-dim"}`}>{i.group}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Download the newest onboard log into the logs folder. */
async function downloadNewestLog() {
  openTools("logs");
  const list = await run(tools.logList());
  if (!list?.length) return;
  const newest = list.reduce((a, b) => (b.id > a.id ? b : a));
  await run(tools.logDownload([newest.id]), "tools.logs.savedOne", { id: newest.id });
}

export function toggleHud() {
  const s = useApp.getState();
  const order = ["full", "minimal", "off"] as const;
  const next = order[(order.indexOf(s.settings.hudOverVideo) + 1) % order.length];
  s.setSettings({ hudOverVideo: next });
}

export function swapView() {
  const s = useApp.getState();
  if (!s.settings.videoAutoStart) return s.toast("info", i18n.t("video.noSource"));
  s.setSettings({ mainView: s.settings.mainView === "map" ? "video" : "map" });
}
