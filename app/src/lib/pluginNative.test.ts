import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));

import { useApp } from "./store";
import { useProposals } from "./pluginProposals";
import { fullAccess, isHelper, kindKey, RISK, sortedPerms, usePlugins, type InstalledPlugin, type Manifest, type Permission, type PluginsState } from "./plugins";
import { emptyNative, handleNativeCall, showNativeNotify } from "./pluginNative";

const helper: Manifest = {
  id: "dev.example.hello-native",
  name: "Hello native",
  version: "0.1.0",
  api: 1,
  kind: "native",
  author: "a",
  license: "MIT",
  description: "d",
  category: "tools",
  permissions: ["system.full", "notify", "params.propose", "mission.propose"],
  net: { domains: [] },
  gadgets: [],
  native: { program: { "x86_64-unknown-linux-gnu": "bin/linux-x64/helper" } },
  vehicles: [],
  firmware: [],
  i18n: {},
};

function installed(m: Manifest, acked: string[], runs = true): InstalledPlugin {
  return { id: m.id, version: m.version, source: "registry", enabled: true, acked, installedAt: 0, manifest: m, problem: null, runs };
}

function setInstalled(list: InstalledPlugin[]) {
  usePlugins.setState({ state: { safe: false, allOff: false, allowUnverified: false, allowUnverifiedNative: false, api: 1, version: "0.1.0", installed: list, builtins: [] } as PluginsState });
}

const t = { sysid: 1, compid: 1, firmware: "ardupilot", class: "copter" };

beforeEach(() => {
  useProposals.setState({ list: [] });
  useApp.setState({
    t: t as never,
    linkUrl: "udp:x",
    params: { RTL_ALT: { name: "RTL_ALT", value: 1500, ptype: 9, index: 0 } },
    mission: [],
  } as never);
  setInstalled([installed(helper, helper.permissions)]);
});

describe("full-access plugins in the UI", () => {
  it("carry the top risk and are told apart from built-in natives", () => {
    expect(RISK["system.full"]).toBe("full");
    expect(sortedPerms(helper)[0]).toBe("system.full");
    expect(fullAccess(helper)).toBe(true);
    expect(isHelper(helper)).toBe(true);
    expect(kindKey(helper)).toBe("program");
    const builtin = { ...helper, permissions: ["telemetry.read"] as Permission[], native: null };
    expect(isHelper(builtin)).toBe(false);
    expect(kindKey(builtin)).toBe("native");
    expect(emptyNative("x").state).toBe("stopped");
  });

  it("turn a program's proposals into the same cards, with the permission checked again", () => {
    const r = handleNativeCall({ plugin: helper.id, rid: 1, method: "params.propose", params: { values: { RTL_ALT: 2000 }, note: "higher" } }) as { changes: number };
    expect(r.changes).toBe(1);
    expect(useProposals.getState().list[0]).toMatchObject({ plugin: helper.id, pluginName: "Hello native", kind: "params", note: "higher" });
    expect(handleNativeCall({ plugin: helper.id, rid: 2, method: "params.get", params: { names: ["RTL_ALT"] } })).toEqual({ RTL_ALT: 1500 });
    handleNativeCall({ plugin: helper.id, rid: 3, method: "mission.propose", params: { items: [{ command: 22, lat: 1, lon: 1, alt: 20 }] } });
    expect(useProposals.getState().list.map((p) => p.kind)).toEqual(["params", "mission"]);
    // Unknown calls, other permissions and a plugin that doesn't run are refused.
    expect(() => handleNativeCall({ plugin: helper.id, rid: 4, method: "flight.run", params: {} })).toThrow(/unknown/);
    setInstalled([installed(helper, ["system.full", "notify"])]);
    expect(() => handleNativeCall({ plugin: helper.id, rid: 5, method: "params.get", params: { names: [] } })).toThrow(/params.propose/);
    setInstalled([installed(helper, helper.permissions, false)]);
    expect(() => handleNativeCall({ plugin: helper.id, rid: 6, method: "mission.get", params: {} })).toThrow();
    // A UI plugin's id can't be used for a program's call.
    const ui = { ...helper, id: "dev.example.ui", kind: "ui" as const, native: null, entry: "index.html" };
    setInstalled([installed(ui, ui.permissions)]);
    expect(() => handleNativeCall({ plugin: ui.id, rid: 7, method: "mission.get", params: {} })).toThrow();
  });

  it("show pop-ups with the plugin's name, only with notify agreed", () => {
    const toast = vi.fn();
    useApp.setState({ toast } as never);
    showNativeNotify({ plugin: helper.id, level: "warn", text: "  above\n10 m " });
    expect(toast).toHaveBeenCalledWith("warn", "Hello native: above 10 m");
    setInstalled([installed(helper, ["system.full"])]);
    showNativeNotify({ plugin: helper.id, level: "info", text: "x" });
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
