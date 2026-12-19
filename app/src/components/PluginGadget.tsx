// A gadget from a plugin: a title row MavCraft draws (with the plugin mark
// and the right-click menu) over the plugin's own page in a sandboxed frame.
// Turned off, removed or not allowed now, it keeps its place with a quiet
// placeholder so the layout doesn't jump.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Lock, LockOpen, Palette, Plug, PowerOff, RotateCw, ShieldAlert, Store, Trash2 } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { GadgetCfg } from "../lib/store";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { inTauri } from "../lib/core";
import { goView } from "../lib/calCancel";
import { gadgetName, pluginName, setAllOff, setEnabled, unverifiedMayRun, usePlugins } from "../lib/plugins";
import { pushConfig, registerFrame } from "../lib/pluginHost";
import { Item, MenuBox, MoveItems, Sep, type MoveTo } from "./GadgetMenu";

export interface PluginFrameCtl {
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  update: (p: Partial<GadgetCfg>) => void;
}
export type PluginMenuAt = { x: number; y: number };

const base = inTauri ? convertFileSrc("", "mcplugin") : "";

/** The URL of a file in a running plugin (served by src-tauri/plugins.rs). */
export function pluginUrl(id: string, file: string, query = "") {
  return `${base}${id}/${file.split("/").map(encodeURIComponent).join("/")}${query}`;
}

/** Ask the frames of one gadget to load their page again (the gadget menu's Reload). */
export function reloadPluginFrame(instance: string) {
  window.dispatchEvent(new CustomEvent("mc-plugin-reload", { detail: instance }));
}

/**
 * The sandboxed frame. `allow-scripts` without `allow-same-origin`: an opaque
 * origin with no way into MavCraft. `version` remounts it when the installed
 * code changes (update, roll back), so the old code never keeps running.
 */
export function PluginFrame(props: { id: string; entry: string; version: string; gadget: { id: string; instance: string } | null; service?: boolean; config?: unknown; setConfig?: (v: unknown) => void; title: string }) {
  const { t } = useTranslation();
  const [run, setRun] = useState(0);
  const [left, setLeft] = useState(false);
  const instance = props.gadget?.instance ?? props.id;
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== instance) return;
      setLeft(false);
      setRun((n) => n + 1);
    };
    window.addEventListener("mc-plugin-reload", on);
    return () => window.removeEventListener("mc-plugin-reload", on);
  }, [instance]);
  if (left) {
    return (
      <div className="absolute inset-0 grid place-items-center text-center px-3 text-dim text-[11px]" data-gl="detail" data-plugin-left>
        <div className="flex flex-col items-center gap-1">
          <ShieldAlert size={16} />
          <span>{t("plugins.gadget.left")}</span>
          <button className="btn h-6 px-2 text-[11px]" onClick={() => (setLeft(false), setRun((n) => n + 1))}>
            {t("plugins.gadget.reload")}
          </button>
        </div>
      </div>
    );
  }
  return <FrameDoc key={`${props.version}/${run}`} {...props} onLeft={() => setLeft(true)} />;
}

function FrameDoc({ id, entry, gadget, service, config, setConfig, title, onLeft }: { id: string; entry: string; gadget: { id: string; instance: string } | null; service?: boolean; config?: unknown; setConfig?: (v: unknown) => void; title: string; onLeft: () => void }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const cfg = useRef(config);
  cfg.current = config;
  const save = useRef(setConfig);
  save.current = setConfig;
  const loads = useRef(0);
  useEffect(() => {
    const win = ref.current?.contentWindow;
    if (!win) return;
    return registerFrame(win, { pluginId: id, gadget, service, getConfig: () => cfg.current ?? {}, setConfig: (v) => save.current?.(v) });
    // One frame element per document run (keyed by the parent); gadget ids don't change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    const win = ref.current?.contentWindow;
    if (win) pushConfig(win, config ?? {});
  }, [config]);
  return (
    <iframe
      ref={ref}
      title={title}
      src={pluginUrl(id, entry, gadget ? `?gadget=${encodeURIComponent(gadget.id)}` : service ? "?service=1" : "")}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="block w-full h-full border-0 bg-transparent"
      data-plugin-frame={id}
      // The page MavCraft loads is the only one a plugin frame may show. A
      // second load means the plugin navigated itself (the main window's CSP
      // already refuses anything but plugin files): the frame is dropped and
      // its broker access with it, until the pilot reloads it.
      onLoad={() => {
        if (++loads.current > 1) onLeft();
      }}
    />
  );
}

export function PluginGadget({ g, frame, menu, setMenu, returnFocus }: { g: GadgetCfg; frame: PluginFrameCtl; menu: PluginMenuAt | null; setMenu: (m: PluginMenuAt | null) => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const [pid, gid] = (g.plugin ?? "/").split("/");
  const inst = usePlugins((s) => s.state?.installed.find((p) => p.id === pid) ?? null);
  const blocked = usePlugins((s) => !!s.index?.blocked.includes(pid));
  const allOff = usePlugins((s) => !!s.state?.allOff);
  const safe = usePlugins((s) => !!s.state?.safe);
  // Re-checked when drones come and go: an unverified plugin stops when a real drone connects.
  useFleet((s) => s.vehicles.map((v) => (v.sim ? "s" : "r")).join(""));
  useApp((s) => s.demo);
  const m = inst?.manifest ?? null;
  const def = m?.gadgets.find((x) => x.id === gid) ?? null;
  const name = m && def ? gadgetName(m, def) : (g.field || pid);
  const unverifiedStop = inst?.source === "sideload" && !unverifiedMayRun();
  const state: "run" | "missing" | "off" | "unverified" | "blocked" = !inst || !m || !def || m.kind !== "ui" || !m.entry ? "missing" : blocked ? "blocked" : !inst.runs ? "off" : unverifiedStop ? "unverified" : "run";
  const Icon = state === "missing" ? Store : state === "off" ? PowerOff : ShieldAlert;
  return (
    <div className="absolute inset-0 flex flex-col" data-testid="plugin-gadget" data-plugin-state={state}>
      <div
        className="flex items-center gap-1.5 h-6 px-2 shrink-0 cursor-default"
        onContextMenu={(ev) => (ev.preventDefault(), ev.stopPropagation(), setMenu({ x: ev.clientX, y: ev.clientY }))}
        title={m ? t("plugins.gadget.from", { name: pluginName(m) }) : undefined}
      >
        <Plug size={11} className="text-primary shrink-0" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim truncate" data-gl="title">
          {name}
        </span>
        {inst?.source === "sideload" && <span className="ms-auto text-[9.5px] text-warn shrink-0">{t("plugins.unverified")}</span>}
      </div>
      <div className="flex-1 min-h-0 relative">
        {state === "run" && m?.entry ? (
          <PluginFrame id={pid} entry={m.entry} version={`${inst?.version}/${inst?.installedAt}`} gadget={{ id: gid, instance: g.id }} config={g.pluginCfg} setConfig={(v) => frame.update({ pluginCfg: v })} title={name} />
        ) : (
          <div className="absolute inset-0 grid place-items-center text-center px-3 text-dim text-[11px] gap-1" data-gl="detail">
            <div className="flex flex-col items-center gap-1">
              <Icon size={16} />
              <span>{state === "off" && safe ? t("plugins.gadget.safe") : state === "off" && allOff ? t("plugins.allOffBanner") : t(`plugins.gadget.${state}`)}</span>
              {/* Safe start can only be left by starting again without --no-plugins. */}
              {state === "off" && inst && !safe && (
                <button className="btn h-6 px-2 text-[11px]" onClick={() => void (allOff ? setAllOff(false) : setEnabled(inst.id, true))}>
                  {t("plugins.turnOn")}
                </button>
              )}
              {state === "missing" && (
                <button className="btn h-6 px-2 text-[11px]" onClick={() => void goView("plugins")}>
                  {t("plugins.openPage")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {menu && <PluginMenu g={g} at={menu} frame={frame} running={state === "run"} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

function PluginMenu({ g, at, frame, running, onClose, returnFocus }: { g: GadgetCfg; at: PluginMenuAt; frame: PluginFrameCtl; running: boolean; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  const reload = () => reloadPluginFrame(g.id);
  return (
    <MenuBox at={at} label={t("plugins.gadget.menu")} onClose={onClose} returnFocus={returnFocus}>
      {running && (
        <Item icon={RotateCw} onClick={run(reload)}>
          {t("plugins.gadget.reload")}
        </Item>
      )}
      <Item icon={Store} onClick={run(() => void goView("plugins"))}>
        {t("plugins.openPage")}
      </Item>
      <Sep />
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("plugins.gadget.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
