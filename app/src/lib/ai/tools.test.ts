import { countArg } from "./args";
import { describe, expect, it } from "vitest";
import { TOOLS, runTool, toolsFor, type AiContext } from "./tools";
import { settingRows } from "./settingStores";
import { SETTING_DEFS } from "./appSettings";
import { useApp } from "../store";
import type { Param, Telemetry } from "../core";
import { healthOf } from "./context";
import type { Docs } from "../paramDocs";

const param = (name: string, value: number, ptype = 4): Param => ({ name, value, ptype, index: 0 });

function ctx(over: Partial<AiContext> = {}): AiContext {
  const params: Record<string, Param> = {};
  for (const p of [param("SERIAL0_BAUD", 115), param("SERIAL0_PROTOCOL", 2), param("SERIAL1_BAUD", 57), param("SERIAL1_PROTOCOL", 2), param("RTL_ALT", 1500), param("INS_ACCOFFS_X", 0.1, 9), param("STAT_RUNTIME", 100)])
    params[p.name] = p;
  const docs: Docs = {
    SERIAL0_BAUD: { g: "SERIAL", t: "e", s: "Serial0 baud rate", v: { "57": "57600", "115": "115200", "921": "921600" }, r: 1 },
    SERIAL0_PROTOCOL: { g: "SERIAL", t: "e", s: "Console protocol selection", v: { "-1": "None", "1": "MAVLink1", "2": "MAVLink2", "5": "GPS", "43": "MAVLink High Latency" } },
    RTL_ALT: { g: "RTL", t: "i", s: "RTL Altitude", u: "cm", min: 30, max: 300000 },
    INS_ACCOFFS_X: { g: "INS", t: "f", s: "Accelerometer offsets", cal: 1 },
    STAT_RUNTIME: { g: "STAT", t: "i", s: "Total run time", ro: 1 },
  };
  return {
    vehicle: { id: "udp#1:1", name: "Copter 1", sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "LOITER", release: "Copter-4.6", board: null },
    params,
    defaults: { RTL_ALT: 1500 },
    docs,
    messages: [{ severity: 3, text: "PreArm: Compass not calibrated", sysid: 1 }],
    vehicles: [],
    vehicleLinks: {},
    telemetry: null,
    appSettings: settingRows(),
    settingsIndex: [{ drawer: "map", label: "Dark map" }],
    modes: [],
    plan: null,
    panels: [],
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true },
    ...over,
  };
}

describe("assistant tools", () => {
  it("only reads or proposes", () => {
    for (const t of TOOLS) expect(["read", "propose"]).toContain(t.kind);
    // No tool is named like an action on the vehicle; suggestions are named as suggestions.
    for (const t of TOOLS) expect(t.name).not.toMatch(/write|send|set_param|set_mode|change_mode|arm\b|disarm|takeoff|land|upload|reboot|calibrat|command|fly/i);
    // change_setting is the one tool that acts, and only on MavCraft's own settings on this computer.
    for (const t of TOOLS.filter((x) => x.kind === "propose")) expect(t.name).toMatch(/^(propose|show|open)_|^change_setting$/);
  });

  it("refuses 57000 baud and points at 57 (57600)", () => {
    const r = runTool("propose_param_change", { name: "serial0_baud", value: 57000, why: "" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.proposal).toBeUndefined();
    expect(JSON.stringify(r.content)).toContain("closest by name: 57 (57600)");
  });

  it("proposes 57 with the USB port and reboot noted, and changes nothing", () => {
    const c = ctx();
    const before = JSON.stringify(c);
    const r = runTool("propose_param_change", { name: "SERIAL0_BAUD", value: 57, why: "match the radio" }, Object.freeze(c));
    expect(r.isError).toBeFalsy();
    expect(r.proposal).toMatchObject({ kind: "param", name: "SERIAL0_BAUD", from: 115, to: 57, fromLabel: "115200", toLabel: "57600", reboot: true, warnings: ["usbPort"] });
    expect(JSON.stringify(c)).toBe(before);
  });

  it("says that a parameter has the value already, kept as a 32-bit number", () => {
    const c = ctx();
    c.params.ATC_RAT_RLL_P = { ...c.params.RTL_ALT, name: "ATC_RAT_RLL_P", value: Math.fround(0.12), ptype: 9 };
    c.docs!.ATC_RAT_RLL_P = { g: "ATC", t: "f", s: "Roll rate P gain" };
    const same = runTool("propose_param_change", { name: "ATC_RAT_RLL_P", value: 0.12, why: "" }, c);
    expect(same.proposal).toBeUndefined();
    expect(JSON.stringify(same.content)).toContain("already 0.12");
    expect(runTool("propose_param_change", { name: "ATC_RAT_RLL_P", value: 0.121, why: "" }, c).proposal).toMatchObject({ to: 0.121 });
  });

  it("checks ranges, read-only, calibration, armed and MAVLink-off", () => {
    expect(runTool("propose_param_change", { name: "RTL_ALT", value: 5, why: "" }, ctx()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "RTL_ALT", value: 2000.5, why: "" }, ctx()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "STAT_RUNTIME", value: 0, why: "" }, ctx()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "NOPE", value: 1, why: "" }, ctx()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "INS_ACCOFFS_X", value: 0, why: "" }, ctx()).proposal).toMatchObject({ warnings: ["calibration"] });
    const armed = ctx({ vehicle: { ...ctx().vehicle!, armed: true } });
    expect(runTool("propose_param_change", { name: "RTL_ALT", value: 2000, why: "" }, armed).proposal).toMatchObject({ warnings: ["armed"] });
    expect(runTool("propose_param_change", { name: "SERIAL0_PROTOCOL", value: 5, why: "" }, ctx()).proposal).toMatchObject({ warnings: ["usbPort", "mavlinkOff"] });
    expect(runTool("propose_param_change", { name: "RTL_ALT", value: 1500, why: "" }, ctx()).proposal).toBeUndefined();
  });

  it("falls back to ArduPilot's baud codes when a port has no docs", () => {
    const r = runTool("propose_param_change", { name: "SERIAL1_BAUD", value: 57600, why: "" }, ctx({ docs: {} }));
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("57 (57600)");
  });

  it("proposes nothing it can't check, and binds a proposal to its vehicle", () => {
    // Docs not loaded yet: no proposal.
    expect(runTool("propose_param_change", { name: "RTL_ALT", value: 2000, why: "" }, ctx({ docs: null })).isError).toBe(true);
    // Whole-number parameters stay whole even without docs for them.
    expect(runTool("propose_param_change", { name: "STAT_RUNTIME", value: 1.5, why: "" }, ctx({ docs: {} })).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "SERIAL1_BAUD", value: "", why: "" }, ctx()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "rtl_alt", value: 2000, why: "" }, ctx()).proposal).toMatchObject({ name: "RTL_ALT", vehicle: "udp#1:1" });
  });

  it("finds mixed-case parameter names", () => {
    const c = ctx({ docs: {} });
    c.params.Sf_RtSpeed = param("Sf_RtSpeed", 5, 9);
    const f = runTool("find_params", { query: "rtspeed" }, c).content as { params: { name: string }[] };
    expect(f.params.map((p) => p.name)).toEqual(["Sf_RtSpeed"]);
    expect(runTool("param_details", { name: "SF_RTSPEED" }, c).content).toMatchObject({ name: "Sf_RtSpeed", value: 5 });
    expect(runTool("propose_param_change", { name: "sf_rtspeed", value: 8, why: "" }, c).proposal).toMatchObject({ name: "Sf_RtSpeed", to: 8 });
  });

  it("treats MAVLink High Latency (43) as MAVLink", () => {
    const c = ctx();
    c.params.SERIAL1_PROTOCOL = param("SERIAL1_PROTOCOL", 43);
    expect(runTool("propose_param_change", { name: "SERIAL1_PROTOCOL", value: -1, why: "" }, c).proposal).toMatchObject({ warnings: ["mavlinkOff"] });
    expect(runTool("propose_param_change", { name: "SERIAL0_PROTOCOL", value: 43, why: "" }, ctx()).proposal).toMatchObject({ warnings: ["usbPort"] });
  });

  it("takes true/false (or on/off) for on/off settings", () => {
    useApp.getState().setSettings({ mapDark: false });
    expect(runTool("change_setting", { id: "map.dark", value: "maybe", why: "" }, ctx()).isError).toBe(true);
    expect(runTool("change_setting", { id: "map.dark", value: "on", why: "" }, ctx()).proposal).toMatchObject({ to: true, toLabel: "On", fromLabel: "Off" });
    expect(runTool("change_setting", { id: "map.dark", value: "true", why: "" }, ctx()).proposal).toMatchObject({ to: true });
  });

  it("reads params, docs and serial ports", () => {
    const f = runTool("find_params", { query: "serial0" }, ctx()).content as { params: { name: string }[] };
    expect(f.params.map((p) => p.name)).toEqual(["SERIAL0_BAUD", "SERIAL0_PROTOCOL"]);
    const byDoc = runTool("find_params", { query: "accelerometer" }, ctx()).content as { params: { name: string }[] };
    expect(byDoc.params.map((p) => p.name)).toEqual(["INS_ACCOFFS_X"]);
    expect(runTool("param_details", { name: "SERIAL0_BAUD" }, ctx()).content).toMatchObject({ value: 115, valueName: "115200", rebootRequired: true });
    const ports = runTool("serial_ports", {}, ctx()).content as { port: string; baudRate: number; protocolName: string }[];
    expect(ports[0]).toMatchObject({ port: "SERIAL0", baudRate: 115200, protocolName: "MAVLink2" });
  });

  it("gives live telemetry in degrees and with units, and says what isn't known", () => {
    const t = { armed: true, mode: "AUTO", roll: Math.PI / 6, pitch: -0.1, yaw: -3.1, heading: 182, airspeed: 17.94, groundspeed: 16, climb: -1.23, alt_rel: 80.04, alt_msl: 664, throttle: 45, gps_fix: 6, gps_sats: 10, gps_hdop: 1.21, battery_voltage: 12.6, battery_current: 8, battery_remaining: -1, link_loss_pct: 0, has_position: true, lat: -35.3, lon: 149.1 } as unknown as Telemetry;
    const live = (x: Partial<Telemetry> = {}) => runTool("live_telemetry", {}, ctx({ telemetry: { ...t, ...x }, share: { ...ctx().share, telemetry: true } })).content;
    expect(live()).toMatchObject({ mode: "AUTO", roll: "30 °", pitch: "-5.7 °", heading: "182 °", airspeed: "17.9 m/s", climb: "-1.2 m/s", alt_rel: "80 m", battery_voltage: "12.6 V", battery_remaining: "unknown", gps_sats: "10", position: { lat: -35.3, lon: 149.1 } });
    expect(live({ has_position: false, lat: 0, lon: 0, battery_remaining: 57 })).toMatchObject({ position: "unknown", battery_remaining: "57 %" });
    expect(live({ battery_voltage: 0, battery_current: 0, gps_hdop: 99.99 })).toMatchObject({ battery_voltage: "unknown", battery_current: "unknown", gps_hdop: "unknown" });
    expect(JSON.stringify(live())).not.toMatch(/null|NaN/);
  });

  it("doesn't give an unknown signal strength (255) or battery level (-1) as a value", () => {
    const h = (x: Partial<Telemetry>) => healthOf({ battery_voltage: 12.6, battery_remaining: 57, rssi: 0, remrssi: 0, rc_rssi: 0, ...x } as unknown as Telemetry, []);
    expect(h({ rssi: 255, remrssi: 255, rc_rssi: 255, battery_remaining: -1 })).toMatchObject({ battery: { remaining: null } });
    expect(h({ battery_voltage: 0, battery_current: 0, gps_hdop: 99.99 })).toMatchObject({ battery: { voltage: null, current: null }, gps: { hdop: null } });
    const link = h({ rssi: 255, remrssi: 255, rc_rssi: 255 }).link;
    expect([link.rssi, link.remRssi, link.rcRssi]).toEqual([undefined, undefined, undefined]);
    expect(h({ rssi: 180, remrssi: 170, rc_rssi: 90 })).toMatchObject({ battery: { remaining: 57 }, link: { rssi: 180, remRssi: 170, rcRssi: 90 } });
  });

  it("follows the share switches", () => {
    const share = { params: false, settings: false, messages: false, telemetry: false, mission: false, logs: false };
    expect(toolsFor(share).map((t) => t.name).sort()).toEqual(["find_settings", "get_vehicle", "list_vehicles", "open_page", "propose_button", "show_setting", "show_vehicle", "troubleshoot", "vehicle_modes"]);
    expect(runTool("find_params", { query: "SERIAL" }, ctx({ share })).isError).toBe(true);
    expect(runTool("live_telemetry", {}, ctx()).isError).toBe(true);
    expect(runTool("recent_messages", {}, ctx()).content).toEqual([{ vehicle: "system 1", sysid: 1, severity: 3, text: "PreArm: Compass not calibrated" }]);
  });

  it("changes only listed app settings, with checked values", () => {
    useApp.getState().setSettings({ theme: "dark", takeoffAlt: 10 });
    expect(runTool("change_setting", { id: "app.theme", value: "light", why: "" }, ctx()).proposal).toMatchObject({ kind: "setting", id: "app.theme", from: "dark", fromLabel: "Dark", to: "light", toLabel: "Light", change: "now" });
    // An option's label works too.
    expect(runTool("change_setting", { id: "app.theme", value: "Light", why: "" }, ctx()).proposal).toMatchObject({ to: "light" });
    const bad = runTool("change_setting", { id: "app.theme", value: "pink", why: "" }, ctx());
    expect(bad.isError).toBe(true);
    expect((bad.content as { error: string }).error).toBe(`value must be one of: "dark" (Dark), "light" (Light)`);
    expect(runTool("change_setting", { id: "vehicle.takeoffAlt", value: 9000, why: "" }, ctx()).isError).toBe(true);
    expect(runTool("change_setting", { id: "vehicle.takeoffAlt", value: "20 m", why: "" }, ctx()).proposal).toMatchObject({ from: 10, to: 20, toLabel: "20 m" });
    expect(runTool("change_setting", { id: "lastLink", value: "tcp:1.2.3.4:5760", why: "" }, ctx()).isError).toBe(true);
    // Nothing that reaches the vehicle or the link is changeable.
    const keys = SETTING_DEFS.map((d) => d.key);
    for (const k of ["lastLink", "viewOnly", "gcsSysid", "gcsHeartbeat", "mavForward", "mavForwardHost", "cotOut", "terrainServe", "paired", "mapTokens"]) expect(keys).not.toContain(k);
    // The same value again changes nothing.
    expect(runTool("change_setting", { id: "app.theme", value: "dark", why: "" }, ctx())).toMatchObject({ content: { unchanged: true } });
    expect(runTool("change_setting", { id: "app.theme", value: "dark", why: "" }, ctx()).proposal).toBeUndefined();
    expect(runTool("show_setting", { label: "dark map" }, ctx()).proposal).toEqual({ kind: "open", drawer: "map", label: "Dark map" });
    // Its section too, for a label that is in the drawer twice.
    const two = ctx({ settingsIndex: [{ drawer: "alerts", label: "Battery low", fold: "alerts.thresholds" }] });
    expect(runTool("show_setting", { label: "Battery low" }, two).proposal).toEqual({ kind: "open", drawer: "alerts", label: "Battery low", fold: "alerts.thresholds" });
    // A built-in plugin's setting opens that plugin's page, not the drawer it used to be in.
    const agent = { ...ctx(), settingsIndex: [{ drawer: "app" as const, label: "Agent control", plugin: "com.uavmatrix.agent-mcp" }] };
    expect(runTool("show_setting", { label: "agent control" }, agent).proposal).toEqual({ kind: "open", drawer: "app", label: "Agent control", plugin: "com.uavmatrix.agent-mcp" });
  });

  it("refuses tools that don't exist", () => {
    for (const name of ["set_param", "arm", "send_mavlink", "upload_mission"]) expect(runTool(name, { name: "SERIAL0_BAUD", value: 57 }, ctx()).isError).toBe(true);
  });
});

describe("tool counts from the model", () => {
  it("keeps a limit between 1 and the maximum", () => {
    expect(countArg(undefined, 30, 80)).toBe(30);
    expect(countArg("x", 30, 80)).toBe(30);
    expect(countArg(-5, 30, 80)).toBe(1);
    expect(countArg(0, 30, 80)).toBe(1);
    expect(countArg(2.7, 30, 80)).toBe(2);
    expect(countArg(500, 30, 80)).toBe(80);
    expect(countArg(10, 400, 2000, 50)).toBe(50);
  });
});
