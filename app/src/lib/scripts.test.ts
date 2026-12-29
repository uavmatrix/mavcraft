import { beforeEach, describe, expect, it } from "vitest";
import { appletVehicle, isEngineInfo, filterApplets, lastError, linesForScript, markChanged, newScriptTemplate, noteScriptingEnable, noteScriptingRuns, noteScriptsBoot, parseLuaError, patchScripts, restartedByHand, scriptName, scriptsOwner, scriptStatus, showScriptsOf, takeMessages, useScripts, type Applet, type ConsoleLine } from "./scripts";

let id = 0;
const line = (text: string, severity = 6): ConsoleLine => ({ id: id++, at: 0, severity, text, error: parseLuaError(text) });

describe("Lua errors", () => {
  it("reads the script and line from runtime errors", () => {
    expect(parseLuaError("Lua: /APM/scripts/mount-poi.lua:42: attempt to index a nil")).toEqual({ script: "mount-poi.lua", line: 42, message: "attempt to index a nil" });
    expect(parseLuaError("Lua: ./scripts/bad.lua:3: syntax error")).toMatchObject({ script: "bad.lua", line: 3 });
    expect(parseLuaError("Lua: Error: /APM/scripts/x.lua:7: boom")).toMatchObject({ script: "x.lua", line: 7, message: "boom" });
  });

  it("handles errors that name the script mid-sentence", () => {
    expect(parseLuaError("Lua: /APM/scripts/slow.lua exceeded time limit")).toEqual({ script: "slow.lua", line: null, message: "exceeded time limit" });
    expect(parseLuaError("Lua: Insufficent memory loading big.lua")).toEqual({ script: "big.lua", line: null, message: "Insufficent memory loading" });
    expect(parseLuaError("Lua: Unable to allocate a heap")).toEqual({ script: null, line: null, message: "Unable to allocate a heap" });
  });

  it("keeps the spaces of a file or folder name", () => {
    // A file downloaded twice is "name (1).lua"; the name came out as "(1).lua" and its error under no script.
    expect(parseLuaError("Lua: Error: ./scripts/bad script.lua:1: unexpected symbol near '='")).toEqual({ script: "bad script.lua", line: 1, message: "unexpected symbol near '='" });
    expect(parseLuaError("Lua: /APM/scripts/my scripts/terrain brake (1).lua:12: boom")).toEqual({ script: "terrain brake (1).lua", line: 12, message: "boom" });
    expect(parseLuaError("Lua: ./scripts/my slow.lua exceeded time limit")).toEqual({ script: "my slow.lua", line: null, message: "exceeded time limit" });
    expect(parseLuaError("Lua: Insufficent memory loading ./scripts/my big.lua")).toEqual({ script: "my big.lua", line: null, message: "Insufficent memory loading" });
    const lines = [line("Lua: Error: ./scripts/bad script.lua:1: unexpected symbol near '='", 2)];
    expect(scriptStatus("bad script.lua", lines, new Set(), true)).toBe("error");
    expect(scriptStatus("script.lua", lines, new Set(), true)).toBe("ok");
  });

  it("ignores engine info and script output", () => {
    expect(parseLuaError("Lua: State memory usage: 4824")).toBeNull();
    expect(parseLuaError("Lua: Running ./scripts/a.lua")).toBeNull();
    expect(parseLuaError("Terrain brake: loaded")).toBeNull();
    expect(isEngineInfo("Scripting: restarted")).toBe(true);
    expect(isEngineInfo("Lua: State memory usage: 4824")).toBe(true);
    expect(isEngineInfo("Lua: /APM/scripts/a.lua:1: x")).toBe(false);
    expect(isEngineInfo("Scripting: Unable to allocate memory")).toBe(false);
  });
});

describe("script status", () => {
  const lines = [line("Lua: /APM/scripts/a.lua:1: old", 2), line("Scripting: restarted", 2), line("Lua: /APM/scripts/b.lua:9: new", 2), line("a: hello")];
  it("errors count only since the last restart", () => {
    expect(scriptStatus("a.lua", lines, new Set(), true)).toBe("ok");
    expect(scriptStatus("b.lua", lines, new Set(), true)).toBe("error");
    expect(lastError("b.lua", lines)?.error?.line).toBe(9);
    expect(lastError("a.lua", lines)).toBeNull();
  });
  it("changed and disabled win", () => {
    expect(scriptStatus("b.lua", lines, new Set(["b.lua"]), true)).toBe("pending");
    expect(scriptStatus("b.lua", lines, new Set(), false)).toBe("off");
  });
  it("finds a script's own lines", () => {
    const l = [line("Terrain brake: 2 m"), line("terrain_brake ready"), line("other"), line("Lua: /APM/scripts/terrain_brake.lua:3: x", 2)];
    expect(linesForScript("terrain_brake.lua", l).map((x) => x.text)).toEqual(["Terrain brake: 2 m", "terrain_brake ready", "Lua: /APM/scripts/terrain_brake.lua:3: x"]);
  });
});

describe("names and templates", () => {
  it("makes safe file names", () => {
    expect(scriptName("my script")).toBe("my_script.lua");
    expect(scriptName("x.LUA")).toBe("x.LUA");
    expect(scriptName("")).toBeNull();
    expect(scriptName("../x")).toBeNull();
    expect(scriptName(".hidden")).toBeNull();
  });
  it("the template is a runnable loop", () => {
    const s = newScriptTemplate("hello.lua");
    expect(s).toContain("return update, 1000");
    expect(s).toContain('"hello: started"');
  });
});

describe("applets", () => {
  const a = (file: string, vehicles: string[], summary = ""): Applet => ({ file, size: 1, title: file, summary, vehicles, doc: null });
  const list = [a("copter_x.lua", ["Copter"]), a("plane_y.lua", ["Plane"]), a("any.lua", [], "battery helper")];
  it("filters by vehicle, keeping applets for any vehicle", () => {
    expect(filterApplets(list, "", "Copter").map((x) => x.file)).toEqual(["copter_x.lua", "any.lua"]);
    expect(filterApplets(list, "", null)).toHaveLength(3);
    expect(filterApplets(list, "BATTERY", null).map((x) => x.file)).toEqual(["any.lua"]);
  });
  it("maps vehicle classes", () => {
    expect(appletVehicle("boat")).toBe("Rover");
    expect(appletVehicle("sub")).toBeNull();
  });
});

describe("scripts of several drones", () => {
  const path = "/APM/scripts/hello.lua";
  const buffer = (text: string) => ({ [path]: { path, name: "hello.lua", text, saved: "" } });
  const shown = () => useScripts.getState();

  beforeEach(() => {
    showScriptsOf(1);
    patchScripts(2, () => ({ buffers: {}, open: null, changed: new Set(), busy: null }));
    shown().set({ buffers: buffer("drone 1"), open: path, changed: new Set(["hello.lua"]) });
  });

  it("puts one drone's open script away when another is shown, and brings it back", () => {
    showScriptsOf(2);
    expect(shown()).toMatchObject({ buffers: {}, open: null });
    expect(shown().changed.size).toBe(0);
    shown().set({ buffers: buffer("drone 2"), open: path });
    showScriptsOf(1);
    expect(shown().buffers[path].text).toBe("drone 1");
    expect(shown().changed.has("hello.lua")).toBe(true);
    showScriptsOf(2);
    expect(shown().buffers[path].text).toBe("drone 2");
  });
  it("gives a transfer that ends after a switch to the drone it was started for", () => {
    const own = scriptsOwner();
    shown().set({ busy: "save" });
    showScriptsOf(2);
    patchScripts(own, () => ({ busy: null, buffers: buffer("saved on 1") }));
    markChanged("late.lua", own);
    expect(shown()).toMatchObject({ busy: null, buffers: {} });
    expect(shown().changed.size).toBe(0);
    showScriptsOf(1);
    expect(shown()).toMatchObject({ busy: null, open: path });
    expect(shown().buffers[path].text).toBe("saved on 1");
    expect(shown().changed.has("late.lua")).toBe(true);
  });
  it("keeps what is shown while no drone is known", () => {
    showScriptsOf(null);
    expect(shown().open).toBe(path);
  });

  it("shows a drone's messages once when its list is loaded again", () => {
    const list = () => [
      { severity: 6, text: "Scripting: restarted", t_ms: 1000 },
      { severity: 6, text: "hello", t_ms: 2000 },
    ];
    showScriptsOf(1);
    takeMessages(list(), null);
    const before = useScripts.getState().lines.length;
    markChanged("a.lua");
    showScriptsOf(2);
    takeMessages(list(), null); // the same words from another drone are its own
    expect(useScripts.getState().lines.slice(-2).map((l) => l.text)).toEqual(["Scripting: restarted", "hello"]);
    showScriptsOf(1);
    takeMessages([...list(), { severity: 6, text: "hello", t_ms: 3000 }], 5);
    expect(useScripts.getState().lines).toHaveLength(before + 1);
    expect([...useScripts.getState().changed]).toContain("a.lua");
  });
});

describe("scripting turned on needs a reboot", () => {
  const waits = () => useScripts.getState().needsReboot;
  beforeEach(() => {
    showScriptsOf(2);
    noteScriptsBoot(2);
    showScriptsOf(1);
    noteScriptsBoot(1);
  });

  it("asks for it from the moment it is on until the vehicle has started again", () => {
    noteScriptingEnable(1, 0, 1);
    expect(waits()).toBe(true);
    noteScriptsBoot(1);
    expect(waits()).toBe(false);
  });
  it("says nothing when scripting was already on, or its state only got known", () => {
    noteScriptingEnable(1, undefined, 1);
    noteScriptingEnable(1, 1, 1);
    expect(waits()).toBe(false);
  });
  it("stops asking when it is turned off again", () => {
    noteScriptingEnable(1, 0, 1);
    noteScriptingEnable(1, 1, 0);
    expect(waits()).toBe(false);
  });
  it("stops asking when the engine turns out to run", () => {
    const before = [{ severity: 2, text: "Scripting: stopped", t_ms: 90000 }];
    noteScriptingEnable(1, 0, 1, before);
    noteScriptingRuns(1, before); // said before it was turned on
    const later = [...before, { severity: 6, text: "EKF3 active", t_ms: 91000 }];
    noteScriptingRuns(1, later);
    expect(waits()).toBe(true);
    noteScriptingRuns(1, [...later, { severity: 2, text: "Scripting: restarted", t_ms: 92000 }]);
    expect(waits()).toBe(false);
  });
  it("keeps it per drone", () => {
    noteScriptingEnable(1, 0, 1);
    showScriptsOf(2);
    expect(waits()).toBe(false);
    showScriptsOf(1);
    expect(waits()).toBe(true);
  });
  it("notices it before the page is opened", () => {
    noteScriptingEnable(7, 0, 1);
    showScriptsOf(7);
    expect(waits()).toBe(true);
    noteScriptsBoot(7);
  });
  it("counts a drone that went away as restarted, not one that armed", () => {
    const ok = { sysid: 1, health: "ok" as const, armed: true };
    expect(restartedByHand([1], [ok], [ok])).toEqual([]);
    expect(restartedByHand([1], [{ sysid: 1, health: "lost" }], [ok])).toEqual([1]);
    expect(restartedByHand([1], [], [ok])).toEqual([1]);
    expect(restartedByHand([1], [], [])).toEqual([]);
  });
});
