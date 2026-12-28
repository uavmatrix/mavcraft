import { describe, expect, it } from "vitest";
import type { Param } from "./core";
import { deliveryView } from "./deliveryFly";

const params = (p: Record<string, number>) => Object.fromEntries(Object.entries(p).map(([name, value], index) => [name, { name, value, ptype: 9, index } as Param]));
const copter = { sysid: 1, firmware: "ardupilot", cls: "copter", loaded: true };

describe("what the Package delivery gadget shows", () => {
  it("the controls with a gripper or a winch, as soon as its parameter is here", () => {
    expect(deliveryView({ ...copter, params: params({ GRIP_ENABLE: 1, WINCH_TYPE: 0 }) })).toBe("ready");
    expect(deliveryView({ ...copter, params: params({ GRIP_ENABLE: 0, WINCH_TYPE: 1 }) })).toBe("ready");
    expect(deliveryView({ ...copter, loaded: false, params: params({ GRIP_ENABLE: 1 }) })).toBe("ready");
  });
  it("says none is set up only once all parameters are here", () => {
    expect(deliveryView({ ...copter, params: params({ GRIP_ENABLE: 0, WINCH_TYPE: 0 }) })).toBe("nothing");
    expect(deliveryView({ ...copter, loaded: false, params: {} })).toBe("waiting");
    expect(deliveryView({ ...copter, firmware: undefined, params: {} })).toBe("waiting");
  });
  it("no controls for a gripper that is on but has no type: ArduPilot takes the commands and moves nothing", () => {
    expect(deliveryView({ ...copter, params: params({ GRIP_ENABLE: 1, GRIP_TYPE: 0, WINCH_TYPE: 0 }) })).toBe("nothing");
    expect(deliveryView({ ...copter, params: params({ GRIP_ENABLE: 1, GRIP_TYPE: 1, WINCH_TYPE: 0 }) })).toBe("ready");
  });
  it("a winch is only a copter's", () => {
    expect(deliveryView({ ...copter, cls: "plane", params: params({ WINCH_TYPE: 1 }) })).toBe("nothing");
    expect(deliveryView({ ...copter, cls: "plane", params: params({ GRIP_ENABLE: 1 }) })).toBe("ready");
  });
  it("no controls without a vehicle, or for another autopilot", () => {
    expect(deliveryView({ ...copter, sysid: null, params: params({ GRIP_ENABLE: 1 }) })).toBe("noVehicle");
    expect(deliveryView({ ...copter, firmware: "px4", params: params({ GRIP_ENABLE: 1 }) })).toBe("unsupported");
  });
});
