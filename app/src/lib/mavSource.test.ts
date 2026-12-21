import { beforeEach, describe, expect, it, vi } from "vitest";

let reply: (v: (number | null)[]) => void = () => {};
vi.mock("./vehicleInvoke", () => ({ invoke: () => new Promise((res) => (reply = res)) }));

import type { Telemetry } from "./core";
import { mavValues } from "./fields";
import { mavSource, readMavValues } from "./mavFields";
import { live } from "./store";

const KEY = "mav:VFR_HUD.alt";
const on = (sysid: number) => (live.t = { sysid } as Telemetry);

describe("raw field values and the vehicle they are of", () => {
  beforeEach(() => {
    mavValues.clear();
    mavSource.sysid = undefined;
  });
  it("name the vehicle they were read from", async () => {
    on(1);
    const done = readMavValues([KEY]);
    reply([12]);
    await done;
    expect(mavValues.get(KEY)).toBe(12);
    expect(mavSource.sysid).toBe(1);
  });
  it("drop a reply that crossed a change of vehicle", async () => {
    on(1);
    const done = readMavValues([KEY]);
    on(2);
    reply([12]);
    await done;
    expect(mavValues.get(KEY)).toBeNaN();
    expect(mavSource.sysid).not.toBe(2);
  });
});
