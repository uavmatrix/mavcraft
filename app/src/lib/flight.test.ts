import { describe, expect, it } from "vitest";
import type { FlightView } from "./core";
import { field, level, setFieldProfile } from "./fields";
import {
  cardShown,
  climbRange,
  compass,
  flightDrawing,
  flightKindOf,
  fmtAltitude,
  fmtDuration,
  fmtFlightTime,
  fromYou,
  mapsUrl,
  recoveryTarget,
  remember,
  tapeSteps,
  type LastFlight,
} from "./flight";
import { UNIT_PRESETS } from "./units";

function view(p: Partial<FlightView> = {}): FlightView {
  return {
    sysid: 1,
    kind: "balloon",
    phase: "descent",
    events: [
      { kind: "launch", at: { lat: 59.9, lon: 10.7, alt: 30, t: 0 } },
      { kind: "burst", at: { lat: 60.0, lon: 11.2, alt: 30_010, t: 5_990 } },
    ],
    launch: { lat: 59.9, lon: 10.7, alt: 30, t: 0 },
    last: { lat: 60.1, lon: 11.5, alt: 12_000, t: 6_600 },
    last_age: 0.5,
    flight_time: 6_600,
    climb: -9.5,
    speed: 20,
    mach: 0.06,
    g: 1,
    max_alt: 30_010,
    max_climb: 5.2,
    max_sink: 48,
    max_speed: 50,
    max_mach: 0.17,
    max_g: 1.2,
    ascent_rate: 5,
    downrange: 60_000,
    prediction: {
      lat: 60.2,
      lon: 11.9,
      alt: 30,
      time_to_land: 1_500,
      radius: 2_000,
      path: [
        [60.1, 11.5, 12_000],
        [60.15, 11.7, 6_000],
        [60.2, 11.9, 30],
      ],
      from_burst: false,
      burst_alt: null,
      if_cut_now: false,
      descent_rate: 5,
      wind_bands: 120,
    },
    settings: { burst_alt: 30_000, descent_rate: 5, ground_alt: null },
    ...p,
  };
}

describe("flight kinds", () => {
  it("knows balloons and rockets by MAV_TYPE", () => {
    expect(flightKindOf(8)).toBe("balloon");
    expect(flightKindOf(9)).toBe("rocket");
    expect(flightKindOf(7)).toBe("other");
    expect(flightKindOf(2)).toBe("other");
    expect(flightKindOf(undefined)).toBe("other");
  });

  it("shows the card for balloons and rockets, always, or never", () => {
    expect(cardShown("auto", "balloon")).toBe(true);
    expect(cardShown("auto", "other")).toBe(false);
    expect(cardShown("on", "other")).toBe(true);
    expect(cardShown("off", "rocket")).toBe(false);
  });
});

describe("formatting", () => {
  it("writes high altitudes in km or grouped feet", () => {
    expect(fmtAltitude(31_240, UNIT_PRESETS.metric)).toBe("31.24 km");
    expect(fmtAltitude(850, UNIT_PRESETS.metric)).toBe("850 m");
    expect(fmtAltitude(30_480, UNIT_PRESETS.imperial)).toBe("100,000 ft");
  });

  it("writes durations and flight times", () => {
    expect(fmtDuration(247)).toBe("4:07");
    expect(fmtDuration(3_725)).toBe("1:02:05");
    expect(fmtFlightTime(65)).toBe("T+1:05");
    expect(fmtFlightTime(-10)).toBe("T-0:10");
  });

  it("gives distance, bearing and compass point from you", () => {
    const r = fromYou({ lat: 60, lon: 10 }, { lat: 60.01, lon: 10 })!;
    expect(r.dist).toBeGreaterThan(1_100);
    expect(r.dist).toBeLessThan(1_125);
    expect(Math.round(r.bearing)).toBe(0);
    expect(fromYou(null, { lat: 1, lon: 1 })).toBeNull();
    expect(compass(44)).toBe("NE");
    expect(compass(359)).toBe("N");
    expect(compass(-90)).toBe("W");
    expect(mapsUrl(60.123456789, 10.5)).toBe("https://www.google.com/maps/search/?api=1&query=60.123457,10.500000");
  });
});

describe("recovery", () => {
  it("goes to the landing, else the prediction, else the last fix", () => {
    expect(recoveryTarget(view({ phase: "landed" }), null)).toMatchObject({ what: "landed", lat: 60.1 });
    expect(recoveryTarget(view(), null)).toMatchObject({ what: "predicted", lat: 60.2 });
    expect(recoveryTarget(view({ prediction: null }), null)).toMatchObject({ what: "last", lat: 60.1 });
    // A copter, or a balloon still on the pad: nothing from the live view.
    expect(recoveryTarget(view({ kind: "other" }), null)).toBeNull();
    expect(recoveryTarget(view({ phase: "ground" }), null)).toBeNull();
  });

  it("remembers the flight to find it after the link or the app is gone", () => {
    const now = 1_000_000;
    const a = remember(view(), now, null)!;
    expect(a).toMatchObject({ sysid: 1, kind: "balloon", landed: false, prediction: { lat: 60.2, lon: 11.9, radius: 2_000 } });
    expect(a.at).toBe(now - 500);
    // Not more than every 5 s...
    expect(remember(view(), now + 2_000, a)).toBe(a);
    // ...but at once on landing.
    const b = remember(view({ phase: "landed", prediction: null }), now + 2_000, a)!;
    expect(b.landed).toBe(true);
    expect(b.prediction).toEqual(a.prediction);
    // Copters are not remembered.
    expect(remember(view({ kind: "other" }), now, null)).toBeNull();
    // Without a live flight, the remembered one gives the target.
    const last: LastFlight = { ...a, prediction: { lat: 61, lon: 12, radius: 900 } };
    expect(recoveryTarget(null, last)).toMatchObject({ what: "predicted", lat: 61 });
    expect(recoveryTarget(null, { ...last, landed: true })).toMatchObject({ what: "landed", lat: 60.1 });
  });

  it("draws the path, the landing area and the events", () => {
    const d = flightDrawing(view(), null, true);
    expect(d.path).toHaveLength(3);
    expect(d.target).toMatchObject({ what: "predicted", radius: 2_000 });
    expect(d.events.map((e) => e.kind)).toEqual(["launch", "burst"]);
    // Prediction hidden: no path or predicted target, events stay.
    const h = flightDrawing(view(), null, false);
    expect(h.path).toHaveLength(0);
    expect(h.target).toBeNull();
    expect(h.events).toHaveLength(2);
    // Landed shows even with the prediction hidden.
    expect(flightDrawing(view({ phase: "landed" }), null, false).target?.what).toBe("landed");
    expect(flightDrawing(null, null, true)).toEqual({ path: [], target: null, events: [] });
  });
});

describe("HUD scaling", () => {
  it("widens tape ticks with the rate", () => {
    expect(tapeSteps(0, [5, 10])).toEqual([5, 10]);
    expect(tapeSteps(5, [5, 10])).toEqual([5, 10]);
    expect(tapeSteps(-40, [5, 10])).toEqual([25, 50]);
    expect(tapeSteps(250, [5, 10])).toEqual([250, 500]);
  });

  it("widens the climb bar", () => {
    expect(climbRange(3)).toBe(5);
    expect(climbRange(-7)).toBe(10);
    expect(climbRange(-45)).toBe(50);
    expect(climbRange(260)).toBe(500);
  });
});

describe("high-altitude field ranges", () => {
  it("stops flagging normal balloon numbers, and restores drone limits after", () => {
    setFieldProfile("highAlt");
    const climb = field("climb");
    expect(climb.max).toBe(50);
    expect(level(-30, climb.bad, climb.warn, climb.crit)).toBe("ok");
    const alt = field("alt_rel");
    expect(alt.max).toBe(40_000);
    expect(level(25_000, alt.bad, alt.warn, alt.crit)).toBe("ok");
    setFieldProfile("default");
    const c2 = field("climb");
    expect(c2.max).toBe(10);
    expect(level(-9, c2.bad, c2.warn, c2.crit)).toBe("crit");
  });
});
