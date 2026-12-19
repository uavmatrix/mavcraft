import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));

import { pluginAdds, usePlugins, type InstalledPlugin, type Manifest, type PluginsState } from "./plugins";
import { pluginCommands, runPluginCommand } from "./pluginCommands";
import { _test, registerFrame, sendCommand } from "./pluginHost";
import { useApp } from "./store";

function ui(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "dev.example.cmd",
    name: "Cmd",
    version: "1.0.0",
    api: 1,
    kind: "ui",
    author: "a",
    license: "MIT",
    description: "d",
    category: "tools",
    entry: "index.html",
    service: "service.html",
    permissions: ["notify", "service"],
    net: { domains: [] },
    gadgets: [],
    commands: [
      { id: "mark", name: "Mark", places: ["palette", "map"] },
      { id: "plain", name: "Plain", places: [] },
      { id: "veh", name: "Vehicle", places: ["vehicle"] },
    ],
    vehicles: [],
    firmware: [],
    i18n: { nb: { commands: { mark: "Merk" } } },
    ...p,
  };
}
const inst = (m: Manifest, runs = true): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs });
const state = (installed: InstalledPlugin[]): PluginsState => ({ safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed, builtins: [] });

function fakeWin() {
  const got: unknown[] = [];
  return { got, win: { postMessage: (m: unknown) => got.push(m) } as unknown as Window };
}

describe("plugin commands", () => {
  it("are offered where the manifest says, Ctrl+K when it says nowhere, only while the plugin runs", () => {
    const m = ui();
    expect(pluginCommands("palette", state([inst(m)])).map((c) => c.c.id)).toEqual(["mark", "plain"]);
    expect(pluginCommands("map", state([inst(m)])).map((c) => c.c.id)).toEqual(["mark"]);
    expect(pluginCommands("vehicle", state([inst(m)])).map((c) => c.c.id)).toEqual(["veh"]);
    expect(pluginCommands("palette", state([inst(m, false)]))).toEqual([]);
  });

  it("go to the service page first, else to the plugin's gadgets", () => {
    const g = fakeWin();
    const s = fakeWin();
    const other = fakeWin();
    const offG = registerFrame(g.win, { pluginId: "dev.example.cmd", gadget: { id: "x", instance: "i" } });
    const offO = registerFrame(other.win, { pluginId: "dev.example.other", gadget: null });
    // Still loading: kept until its SDK says hello, then sent.
    expect(sendCommand("dev.example.cmd", "mark", { at: { lat: 1, lon: 2 } })).toBe(1);
    expect(g.got.length).toBe(0);
    _test.ready(g.win);
    expect(g.got.at(-1)).toMatchObject({ ev: "command", data: { id: "mark", at: { lat: 1, lon: 2 }, vehicle: null } });
    const offS = registerFrame(s.win, { pluginId: "dev.example.cmd", gadget: null, service: true });
    _test.ready(s.win);
    const before = g.got.length;
    expect(sendCommand("dev.example.cmd", "veh", { vehicle: 3 })).toBe(1);
    expect(s.got.at(-1)).toMatchObject({ ev: "command", data: { id: "veh", at: null, vehicle: 3 } });
    expect(g.got.length).toBe(before);
    expect(other.got.some((x) => (x as { ev?: string }).ev === "command")).toBe(false);
    [offG, offO, offS].forEach((f) => f());
    expect(sendCommand("dev.example.cmd", "mark")).toBe(0);
  });

  it("say so when nothing of the plugin runs to take one", async () => {
    const m = ui();
    usePlugins.setState({ state: state([inst(m)]) });
    const toast = vi.fn();
    useApp.setState({ toast } as never);
    await runPluginCommand(m, m.commands![0]);
    expect(toast).toHaveBeenCalledWith("warn", expect.any(String));
  });

  it("are listed on the plugin page in MavCraft's language", () => {
    const adds = pluginAdds(ui(), "nb").filter((a) => a.id.startsWith("command:"));
    expect(adds.map((a) => [a.id, a.kind, a.name])).toEqual([
      ["command:mark", "menu", "Merk"],
      ["command:plain", "menu", "Plain"],
      ["command:veh", "menu", "Vehicle"],
    ]);
  });
});
