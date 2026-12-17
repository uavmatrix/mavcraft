import { describe, expect, it } from "vitest";
import type { FlightForecast, FlightView } from "./core";
import { field, level, setFieldProfile } from "./fields";
import {
  cardShown,
  flightToasts,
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
  canCutDown,
  flightExtent,
  forecastRequest,
  gpsModelWarning,
  launchTimeInput,
  parseLaunchTime,
  validRelease,
  showsModeChip,
  hudMode,
  MAV_TYPE_FREE_BALLOON,
  MAV_TYPE_ROCKET,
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
    forecast: null,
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
    // Launch/apogee/landing pop-ups follow the card: not for a plane or copter by default.
    expect(flightToasts(1, "auto")).toBe(false);
    expect(flightToasts(2, "auto")).toBe(false);
    expect(flightToasts(8, "auto")).toBe(true);
    expect(flightToasts(9, "auto")).toBe(true);
    expect(flightToasts(1, "on")).toBe(true);
    expect(flightToasts(9, "off")).toBe(false);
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
    expect(flightDrawing(null, null, true)).toEqual({ path: [], forecast: null, target: null, events: [] });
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

const FORECAST: FlightForecast = {
  request: { lat: 59.9, lon: 10.7, alt: 30, launch_time: 1_796_551_200, ascent_rate: 5, burst_alt: 30_000, descent_rate: 5 },
  path: [
    [59.9, 10.7, 30, 0],
    [60.0, 11.3, 30_000, 6_000],
    [60.05, 11.6, 40, 8_000],
  ],
  burst: [60.0, 11.3, 30_000],
  landing: [60.05, 11.6, 40],
  flight_time: 8_000,
  dataset: "2026120506",
};

describe("forecast flight", () => {
  const prefs = { ascent_rate: 5, burst_alt: 30_000, descent_rate: 5 };

  it("asks from the balloon on the pad, or from you", () => {
    const pad = view({ phase: "ground", last: { lat: 59.9, lon: 10.7, alt: 120, t: 10 } });
    expect(forecastRequest("vehicle", pad, null, 1_796_551_200.4, prefs)).toEqual({
      lat: 59.9,
      lon: 10.7,
      alt: 120,
      launch_time: 1_796_551_200,
      ascent_rate: 5,
      burst_alt: 30_000,
      descent_rate: 5,
    });
    const you = { lat: 60, lon: 11, altMsl: 80 };
    expect(forecastRequest("you", pad, you, 1_796_551_200, prefs)?.alt).toBe(80);
    expect(forecastRequest("you", pad, { lat: 60, lon: 11, altMsl: null }, 1_796_551_200, prefs)?.alt).toBe(0);
    // Nothing to launch from.
    expect(forecastRequest("you", pad, null, 1_796_551_200, prefs)).toBeNull();
    expect(forecastRequest("vehicle", view({ last: null }), you, 1_796_551_200, prefs)).toBeNull();
  });

  it("reads and writes the launch time field in local time", () => {
    const t = parseLaunchTime("2026-12-05T14:30");
    expect(t).toBe(new Date(2026, 11, 5, 14, 30).getTime() / 1000);
    expect(launchTimeInput(t!)).toBe("2026-12-05T14:30");
    expect(parseLaunchTime("")).toBeNull();
    expect(parseLaunchTime("tomorrow")).toBeNull();
  });

  it("draws the forecast path and landing, also before launch", () => {
    const pad = view({ phase: "ground", events: [], prediction: null, forecast: FORECAST });
    const d = flightDrawing(pad, null, true);
    expect(d.forecast?.path).toEqual([
      [59.9, 10.7],
      [60.0, 11.3],
      [60.05, 11.6],
    ]);
    expect(d.forecast?.landing).toMatchObject({ lat: 60.05, lon: 11.6 });
    expect(d.target).toBeNull();
    // Hidden with the prediction, and part of "show the whole flight".
    expect(flightDrawing(pad, null, false).forecast).toBeNull();
    expect(flightExtent([], d, null)).toContainEqual([60.05, 11.6]);
    expect(flightDrawing(view(), null, true).forecast).toBeNull();
  });
});

describe("cutdown", () => {
  it("is offered until the payload is coming down", () => {
    expect(canCutDown(view({ phase: "ground" }))).toBe(true);
    expect(canCutDown(view({ phase: "ascent" }))).toBe(true);
    expect(canCutDown(view({ phase: "float" }))).toBe(true);
    expect(canCutDown(view({ phase: "descent" }))).toBe(false);
    expect(canCutDown(view({ phase: "landed" }))).toBe(false);
    expect(canCutDown(view({ kind: "other", phase: "ascent" }))).toBe(false);
    expect(canCutDown(null)).toBe(false);
  });

  it("only sends releases the vehicle can take", () => {
    expect(validRelease({ kind: "parachute" })).toBe(true);
    expect(validRelease({ kind: "servo", channel: 9, pwm: 1900 })).toBe(true);
    expect(validRelease({ kind: "servo", channel: 0, pwm: 1900 })).toBe(false);
    expect(validRelease({ kind: "servo", channel: 17, pwm: 1900 })).toBe(false);
    expect(validRelease({ kind: "servo", channel: 9, pwm: 3000 })).toBe(false);
    expect(validRelease({ kind: "relay", instance: 0 })).toBe(true);
    expect(validRelease({ kind: "relay", instance: -1 })).toBe(false);
    expect(validRelease({ kind: "relay", instance: 16 })).toBe(false);
  });
});

describe("GPS dynamic model", () => {
  it("warns when an ArduPilot GPS isn't airborne", () => {
    expect(gpsModelWarning("balloon", "ardupilot", 0)).toBe("notAirborne");
    expect(gpsModelWarning("balloon", "ardupilot", 4)).toBe("notAirborne");
    expect(gpsModelWarning("balloon", "ardupilot", 6)).toBeNull();
    expect(gpsModelWarning("balloon", "ardupilot", 8)).toBeNull();
    expect(gpsModelWarning("rocket", "ardupilot", 6)).toBe("rocketG");
    expect(gpsModelWarning("rocket", "ardupilot", 8)).toBeNull();
  });

  it("says nothing when it can't know", () => {
    expect(gpsModelWarning("balloon", "ardupilot", undefined)).toBeNull();
    expect(gpsModelWarning("balloon", "generic", 0)).toBeNull();
    expect(gpsModelWarning("balloon", null, 0)).toBeNull();
    expect(gpsModelWarning("other", "ardupilot", 0)).toBeNull();
  });
});


describe("showsModeChip", () => {
  it("shows a balloon's or rocket's phase, not an Unknown mode", () => {
    expect(showsModeChip(MAV_TYPE_FREE_BALLOON, "UNKNOWN", 0)).toBe(false);
    expect(showsModeChip(MAV_TYPE_ROCKET, "UNKNOWN", 0)).toBe(false);
    expect(showsModeChip(MAV_TYPE_ROCKET, "UNKNOWN", 5)).toBe(false);
  });
  it("keeps the mode chip for other vehicles and for a balloon with modes", () => {
    expect(showsModeChip(2, "UNKNOWN", 0)).toBe(true);
    expect(showsModeChip(2, "LOITER", 20)).toBe(true);
    expect(showsModeChip(MAV_TYPE_FREE_BALLOON, "AUTO", 20)).toBe(true);
  });
});

describe("hudMode", () => {
  it("writes no Unknown mode on a balloon's or rocket's HUD", () => {
    expect(hudMode(MAV_TYPE_FREE_BALLOON, "UNKNOWN")).toBe("");
    expect(hudMode(MAV_TYPE_ROCKET, "UNKNOWN")).toBe("");
    expect(hudMode(MAV_TYPE_FREE_BALLOON, "AUTO")).toBe("AUTO");
    expect(hudMode(2, "UNKNOWN")).toBe("UNKNOWN");
  });
});
