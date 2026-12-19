import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: () => "" }));

import { pluginAdds, type InstalledPlugin, type Manifest, type PluginsState } from "./plugins";
import { replacedBy, replacementFor, setReplacement, usePluginViews } from "./pluginViews";

function ui(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "dev.example.cockpit",
    name: "Cockpit",
    version: "1.0.0",
    api: 1,
    kind: "ui",
    author: "a",
    license: "MIT",
    description: "d",
    category: "tools",
    entry: "index.html",
    permissions: ["gadget", "ui.replace"],
    net: { domains: [] },
    gadgets: [{ id: "big", name: "Big", width: 240, height: 140 }],
    replaces: [{ view: "fly", gadget: "big" }],
    vehicles: [],
    firmware: [],
    i18n: { nb: { gadgets: { big: "Stor" } } },
    ...p,
  };
}
const inst = (m: Manifest, p: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true, ...p });
const state = (i: InstalledPlugin[], p: Partial<PluginsState> = {}): PluginsState => ({ safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: i, builtins: [], ...p });
const yes = () => true;

beforeEach(() => usePluginViews.setState({ on: {}, cfg: {} }));

describe("plugin views", () => {
  it("is off until the pilot turns it on, and Use built-in view turns it off again", () => {
    const m = ui();
    const st = state([inst(m)]);
    expect(replacementFor("fly", st, usePluginViews.getState().on, yes)).toBeNull();
    setReplacement("fly", m.id);
    expect(replacedBy("fly", m.id)).toBe(true);
    const r = replacementFor("fly", st, usePluginViews.getState().on, yes);
    expect(r?.gadget.id).toBe("big");
    expect(r?.view).toBe("fly");
    // Only for the views it lists.
    setReplacement("plan", m.id);
    expect(replacementFor("plan", st, usePluginViews.getState().on, yes)).toBeNull();
    setReplacement("fly", null);
    expect(replacementFor("fly", st, usePluginViews.getState().on, yes)).toBeNull();
    // Remembered per view.
    expect(usePluginViews.getState().on).toEqual({ plan: m.id });
  });

  it("never shows while it may not run or wasn't agreed to", () => {
    const m = ui();
    const on = { fly: m.id };
    expect(replacementFor("fly", state([inst(m)], { safe: true }), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(m, { runs: false })]), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(m, { acked: ["gadget"] })]), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(ui({ permissions: ["gadget"] }))]), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(ui({ kind: "pack" }))]), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(ui({ replaces: [{ view: "fly", gadget: "gone" }] }))]), on, yes)).toBeNull();
    expect(replacementFor("fly", state([inst(m, { source: "sideload" })]), on, () => false)).toBeNull();
    expect(replacementFor("fly", state([inst(m, { source: "sideload" })]), on, yes)).not.toBeNull();
    expect(replacementFor("fly", state([]), on, yes)).toBeNull();
    expect(replacementFor("fly", null, on, yes)).toBeNull();
  });

  it("lists what it replaces on the plugin's page, after its gadgets", () => {
    const adds = pluginAdds(ui(), "nb");
    expect(adds.map((a) => a.id)).toEqual(["gadget:big", "replace:fly"]);
    expect(adds[1]).toMatchObject({ kind: "replace", name: "Stor", open: "view:fly" });
    expect(pluginAdds(ui({ replaces: [{ view: "params", gadget: "big", name: "Tuner" }] }), "en")[1].name).toBe("Tuner");
  });
});
