import { describe, expect, it } from "vitest";
import { askFor } from "./safety";
import {
  chipState,
  defaultCallsign,
  fmtIcao,
  fmtSquawk,
  forgetSquawk,
  keepSquawksOf,
  nextControl,
  parseIcao,
  randomIcao,
  rememberSquawk,
  squawkAfterEmergency,
  squawkFor,
  typeDigit,
  validSquawk,
  type TransponderView,
  type XpdrStatus,
} from "./transponder";

const status = (o: Partial<XpdrStatus> = {}): XpdrStatus => ({
  age_ms: 300,
  stale: false,
  squawk: 7000,
  mode: "alt",
  state: 0xf0,
  ident: false,
  on_ground: false,
  interrogated: false,
  nic: 8,
  nacp: 9,
  temp_c: 41,
  fault: 0,
  flight_id: "UAV1",
  ...o,
});

const view = (o: Partial<TransponderView> = {}): TransponderView => ({
  sysid: 1,
  kind: "uavionix_ucp",
  controllable: true,
  status: status(),
  health: null,
  commanded: null,
  ident_active: false,
  ...o,
});

const ap = { ADSB_TYPE: { value: 3 }, ADSB_SQUAWK: { value: 1200 }, ADSB_RF_SELECT: { value: 1 } };

describe("squawk codes", () => {
  it("takes four octal digits only", () => {
    expect([0, 1200, 7000, 7777, 17].every(validSquawk)).toBe(true);
    expect([8, 1280, 7778, 9999, -1, 12.5].some(validSquawk)).toBe(false);
    expect(fmtSquawk(17)).toBe("0017");
  });

  it("types digits into the entry and ignores 8 and 9", () => {
    expect(typeDigit("", "7")).toBe("7");
    expect(typeDigit("70", "8")).toBe("70");
    expect(typeDigit("700", "0")).toBe("7000");
    expect(typeDigit("7000", "1")).toBe("1");
  });

  it("maps emergencies to their squawks; the others keep the squawk", () => {
    expect(squawkFor("general")).toBe(7700);
    expect(squawkFor("no_comm")).toBe(7600);
    expect(squawkFor("unlawful_interference")).toBe(7500);
    expect(squawkFor("minimum_fuel")).toBeNull();
    expect(squawkFor("none")).toBeNull();
  });
});

describe("chip", () => {
  it("hides without an ArduPilot transponder driver", () => {
    expect(chipState(view(), ap, "px4").show).toBe(false);
    expect(chipState(view(), { ...ap, ADSB_TYPE: { value: 0 } }, "ardupilot").show).toBe(false);
    expect(chipState(null, ap, "ardupilot").show).toBe(false);
  });

  it("shows what a UCP transponder reports", () => {
    const c = chipState(view(), ap, "ardupilot");
    expect(c).toMatchObject({ show: true, squawk: 7000, mode: "alt", tone: "ok", reported: true });
  });

  it("is red for an emergency squawk and amber for faults or no status", () => {
    expect(chipState(view({ status: status({ squawk: 7700 }) }), ap, "ardupilot").tone).toBe("bad");
    expect(chipState(view({ status: status({ fault: 64 }) }), ap, "ardupilot")).toMatchObject({ tone: "warn", why: "txFail" });
    expect(chipState(view({ status: status({ stale: true }) }), ap, "ardupilot")).toMatchObject({ tone: "warn", why: "stale" });
    expect(chipState(view({ status: null }), ap, "ardupilot")).toMatchObject({ tone: "warn", why: "noStatus", squawk: 1200 });
    expect(chipState(view({ status: status({ mode: "standby", state: 0 }) }), ap, "ardupilot")).toMatchObject({ tone: "off", why: "standby" });
  });

  it("uses what was sent for a Sagetech MX, which reports only faults", () => {
    const mx = view({
      kind: "sagetech_mxs",
      status: status({ squawk: 0, mode: "standby", state: 0 }),
      commanded: { control: { squawk: 4521, mode: "alt", emergency: "none", ident: false }, age_ms: 100 },
    });
    expect(chipState(mx, { ...ap, ADSB_TYPE: { value: 4 } }, "ardupilot")).toMatchObject({ squawk: 4521, mode: "alt", reported: false, tone: "ok" });
  });

  it("reads squawk and transmit from parameters for the ping driver", () => {
    const ping = view({ kind: "uavionix_mavlink", controllable: false, status: null, health: { age_ms: 200, stale: false, ok: true, tx_fail: false, rx_fail: false } });
    const p = { ADSB_TYPE: { value: 1 }, ADSB_SQUAWK: { value: 7000 }, ADSB_RF_SELECT: { value: 3 } };
    expect(chipState(ping, p, "ardupilot")).toMatchObject({ squawk: 7000, mode: "alt", tone: "ok" });
    expect(chipState(ping, { ...p, ADSB_RF_SELECT: { value: 1 } }, "ardupilot")).toMatchObject({ mode: "standby", why: "txOff" });
    expect(chipState({ ...ping, health: null }, p, "ardupilot")).toMatchObject({ tone: "warn", why: "noHealth" });
  });
});

describe("nextControl", () => {
  it("keeps the rest of the state when one thing changes", () => {
    expect(nextControl(view(), { ident: true })).toEqual({ squawk: 7000, mode: "alt", emergency: "none", ident: true });
    expect(nextControl(view(), { squawk: 4521 })).toMatchObject({ squawk: 4521, mode: "alt", ident: false });
  });

  it("keeps a declared emergency until it is cancelled", () => {
    const v = view({ commanded: { control: { squawk: 7700, mode: "alt", emergency: "general", ident: false }, age_ms: 10 } });
    expect(nextControl(v, { ident: true })?.emergency).toBe("general");
    expect(nextControl(v, { squawk: 7000, emergency: "none" })?.emergency).toBe("none");
  });

  it("needs a mode when the transponder has not said which one it is in", () => {
    const mx = view({ kind: "sagetech_mxs", status: null });
    expect(nextControl(mx, { squawk: 1200 }, ap)).toBeNull();
    expect(nextControl(mx, { mode: "alt" }, ap)).toMatchObject({ squawk: 1200, mode: "alt" });
  });
});

describe("ICAO address", () => {
  it("parses and formats six hex digits", () => {
    expect(parseIcao("a1b2c3")).toBe(0xa1b2c3);
    expect(parseIcao("0x00ABCD")).toBe(0xabcd);
    expect(parseIcao("000000")).toBeNull();
    expect(parseIcao("FFFFFF")).toBeNull();
    expect(parseIcao("G12345")).toBeNull();
    expect(parseIcao("1234567")).toBeNull();
    expect(fmtIcao(0xabcd)).toBe("00ABCD");
    expect(defaultCallsign(0xa1b2c3)).toBe("ARDUB2C3");
  });

  it("never generates the reserved addresses", () => {
    const seq = [0, 0.99999999, 0.5];
    const n = randomIcao(() => seq.shift()!);
    expect(n).toBe(0x800000);
  });
});

describe("safety", () => {
  it("always asks before an emergency, and before standby while armed", () => {
    expect(askFor({ kind: "transponder", what: "emergency", code: "7700" }, false)).toMatchObject({ key: "xpdrEmergency", danger: true });
    expect(askFor({ kind: "transponder", what: "standby" }, false)).toBeNull();
    expect(askFor({ kind: "transponder", what: "standby" }, true)).toMatchObject({ key: "xpdrStandbyArmed" });
  });
});

describe("the squawk after an emergency", () => {
  it("goes back to the code each vehicle had", () => {
    rememberSquawk(1, 4521);
    rememberSquawk(2, 1200);
    expect(squawkAfterEmergency(1, 7700, 7000)).toBe(4521);
    expect(squawkAfterEmergency(2, 7700, 7000)).toBe(1200);
    // Going from one emergency code to another keeps the first code.
    rememberSquawk(1, 7700);
    expect(squawkAfterEmergency(1, 7600, 7000)).toBe(4521);
  });
  it("forgets the code once the emergency is over", () => {
    rememberSquawk(1, 4521);
    forgetSquawk(1);
    expect(squawkAfterEmergency(1, 7700, 1234)).toBe(1234);
  });
  it("drops the code of a vehicle that left, for the next one with its id", () => {
    rememberSquawk(1, 4521);
    rememberSquawk(2, 1200);
    keepSquawksOf(new Set([2]));
    expect(squawkAfterEmergency(1, 7700, 1234)).toBe(1234);
    expect(squawkAfterEmergency(2, 7700, 1234)).toBe(1200);
  });
  it("keeps a normal code that is shown", () => {
    rememberSquawk(1, 4521);
    expect(squawkAfterEmergency(1, 2000, 7000)).toBe(2000);
  });
  it("uses the parameter, then VFR, when no code was kept", () => {
    expect(squawkAfterEmergency(3, 7700, 1234)).toBe(1234);
    expect(squawkAfterEmergency(3, 7700, 7700)).toBe(7000);
    expect(squawkAfterEmergency(3, null, undefined)).toBe(7000);
  });
});
