import { describe, expect, it } from "vitest";
import { filterGroups, groupHz, prettyAutopilot, prettyType } from "./inspector";
import type { MsgGroup, MsgStat } from "./tools";
import { useApp } from "./store";

const msg = (name: string, id: number, hz = 1): MsgStat => ({ key: `k:${id}`, id, name, count: 1, hz, age_ms: 0, fields: null });
const group = (p: Partial<MsgGroup>): MsgGroup => ({
  key: "rx:1:1:1",
  out: false,
  sysid: 1,
  compid: 1,
  link: "udp:0.0.0.0:14550",
  kind: "autopilot",
  mav_type: "MAV_TYPE_QUADROTOR",
  autopilot: "MAV_AUTOPILOT_ARDUPILOTMEGA",
  messages: [msg("HEARTBEAT", 0), msg("ATTITUDE", 30, 10)],
  ...p,
});
const ap = group({});
const cam = group({ key: "rx:1:100:1", compid: 100, kind: "camera", mav_type: "MAV_TYPE_CAMERA", autopilot: "MAV_AUTOPILOT_INVALID", messages: [msg("HEARTBEAT", 0), msg("CAMERA_INFORMATION", 259)] });
const ours = group({ key: "tx:255:190:1", out: true, sysid: 255, compid: 190, kind: "gcs", mav_type: null, autopilot: null, messages: [msg("HEARTBEAT", 0), msg("RC_CHANNELS_OVERRIDE", 70, 25)] });

describe("inspector names", () => {
  it("shortens MAVLink enum names", () => {
    expect(prettyType("MAV_TYPE_QUADROTOR")).toBe("Quadrotor");
    expect(prettyType("MAV_TYPE_FIXED_WING")).toBe("Fixed wing");
    expect(prettyType(null)).toBe("");
    expect(prettyAutopilot("MAV_AUTOPILOT_ARDUPILOTMEGA")).toBe("ArduPilot");
    expect(prettyAutopilot("MAV_AUTOPILOT_PX4")).toBe("PX4");
    expect(prettyAutopilot("MAV_AUTOPILOT_INVALID")).toBe("");
    expect(prettyAutopilot("MAV_AUTOPILOT_SLUGS")).toBe("Slugs");
  });
  it("adds up a group's rate", () => {
    expect(groupHz(ap)).toBe(11);
  });
});

describe("inspector filter", () => {
  const all = [ap, cam, ours];
  it("hides our own messages unless Show GCS is on", () => {
    expect(filterGroups(all, "", false).map((g) => g.key)).toEqual([ap.key, cam.key]);
    expect(filterGroups(all, "", true).map((g) => g.key)).toEqual([ap.key, cam.key, ours.key]);
  });
  it("keeps only matching messages and drops empty groups", () => {
    const r = filterGroups(all, "heartbeat", true);
    expect(r.map((g) => g.messages.map((m) => m.name))).toEqual([["HEARTBEAT"], ["HEARTBEAT"], ["HEARTBEAT"]]);
    expect(filterGroups(all, "rc_channels", false)).toEqual([]);
    expect(filterGroups(all, "rc_channels", true).map((g) => g.key)).toEqual([ours.key]);
  });
  it("matches a message id exactly", () => {
    expect(filterGroups(all, "30", false).flatMap((g) => g.messages.map((m) => m.id))).toEqual([30]);
  });
  it("keeps every message of a sender that matches by kind, type or ids", () => {
    const label = (k: string) => (k === "camera" ? "Camera" : k);
    expect(filterGroups(all, "camera", false, label)).toEqual([cam]);
    expect(filterGroups(all, "1:100", false)).toEqual([cam]);
    expect(filterGroups(all, "quadrotor", false)).toEqual([ap]);
  });
});
describe("inspector link filter", () => {
  it("matches a link by the name shown, not only its URL", () => {
    const id = "b".repeat(64);
    useApp.getState().setSettings({ uavcastDrones: [{ id, name: "DF3" }] });
    const df3 = group({ key: "rx:3:1:1", sysid: 3, link: `uavlink:${id}` });
    expect(filterGroups([ap, df3], "df3", false)).toEqual([df3]);
    expect(filterGroups([ap, df3], id.slice(0, 10), false)).toEqual([df3]);
    useApp.getState().setSettings({ uavcastDrones: [] });
  });
});
