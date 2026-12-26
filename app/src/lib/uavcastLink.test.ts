import { beforeEach, describe, expect, it, vi } from "vitest";

// The deep link fills the store and opens the Add-vehicle panel; stub both.
const { openAddDrone, state } = vi.hoisted(() => ({
  openAddDrone: vi.fn(),
  state: { addDronePrefill: null as unknown },
}));
vi.mock("./fleet", () => ({
  openAddDrone,
  useFleet: {
    getState: () => ({
      set: (p: { addDronePrefill?: unknown }) => Object.assign(state, p),
    }),
  },
}));

import { handleUavcastLinkUrl } from "./uavcastLink";

const ID = "a".repeat(64);

describe("handleUavcastLinkUrl", () => {
  beforeEach(() => {
    openAddDrone.mockClear();
    state.addDronePrefill = null;
  });

  it("fills in a valid Connect ID and opens the panel, never connecting", () => {
    expect(handleUavcastLinkUrl(`uavcast-link:${ID}?name=DF3`)).toBe(true);
    expect(state.addDronePrefill).toEqual({ id: ID, name: "DF3" });
    expect(openAddDrone).toHaveBeenCalledTimes(1);
  });

  it("accepts the scheme with a double slash", () => {
    expect(handleUavcastLinkUrl(`uavcast-link://${ID}`)).toBe(true);
    expect(state.addDronePrefill).toEqual({ id: ID, name: "" });
  });

  it("ignores a malformed link and changes nothing", () => {
    expect(handleUavcastLinkUrl("uavcast-link:nothex")).toBe(false);
    expect(handleUavcastLinkUrl(`uavcast-link:${"a".repeat(32)}`)).toBe(false);
    expect(handleUavcastLinkUrl("file:///tmp/log.bin")).toBe(false);
    expect(state.addDronePrefill).toBeNull();
    expect(openAddDrone).not.toHaveBeenCalled();
  });
});
