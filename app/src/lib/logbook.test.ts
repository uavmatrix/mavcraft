import { describe, expect, it } from "vitest";
import { aircraftName, aircraftTotals, dueParts, fittedParts, flightTimesOk, fmtDuration, fmtHours, keepDraft, partStatus, pilotNames, pilotTotals, selectFlights, simNotLogged, wholeInterval, type LogbookView } from "./logbook";
import { aircraft, book, flight, part } from "./logbook.fixtures";

const H = 3_600_000;
const DAY = 86_400_000;

describe("totals", () => {
  const d = book(
    [flight({ id: "1", airS: 1800, landingMs: 5 }), flight({ id: "2", airS: 1200, landingMs: 9, pilot: "Ola" }), flight({ id: "3", airS: 999, simulated: true })],
    [aircraft({ baseAirS: 3600, baseFlights: 10 })],
  );

  it("adds the time from before the logbook and leaves simulated flights out", () => {
    expect(aircraftTotals(d, "fc:a")).toEqual({ flights: 12, airS: 6600, lastMs: 9 });
  });

  it("counts a pilot's night time", () => {
    expect(pilotTotals(d, { "1": 0.5, "2": 0 }, "Kari")).toEqual({ flights: 1, airS: 1800, nightS: 900, lastMs: 5 });
  });

  it("lists pilots once, also those only on old flights", () => {
    const d2 = { ...book([flight({ id: "1" }), flight({ id: "2", pilot: "Ola" }), flight({ id: "3", pilot: "" })], []), pilots: [{ name: "Kari", licence: "" }] };
    expect(pilotNames(d2)).toEqual(["Kari", "Ola"]);
  });

  it("filters flights by pilot, period and text, newest first", () => {
    const d2 = book([flight({ id: "a", takeoffMs: 1, remarks: "Mast 4" }), flight({ id: "b", takeoffMs: 2 }), flight({ id: "c", takeoffMs: 3, pilot: "Ola" })], []);
    expect(selectFlights(d2, { pilot: "Kari" }).map((f) => f.id)).toEqual(["b", "a"]);
    expect(selectFlights(d2, { fromMs: 2, toMs: 3 }).map((f) => f.id)).toEqual(["b"]);
    expect(selectFlights(d2, { q: "mast" }).map((f) => f.id)).toEqual(["a"]);
    expect(selectFlights(d2, {}, true).map((f) => f.id)).toEqual(["a", "b", "c"]);
  });
});

describe("service intervals", () => {
  const totals = { flights: 40, airS: 45 * 3600, lastMs: null };

  it("is due by whichever interval is used up most", () => {
    const p = part({ everyHours: 50, everyFlights: 100, sinceAirS: 0, sinceFlights: 0 });
    const s = partStatus(p, totals, 0);
    expect(s.by).toBe("hours");
    expect(s.share).toBeCloseTo(0.9);
    expect(s.due).toBe("soon");
    expect(partStatus(part({ everyFlights: 40 }), totals, 0).due).toBe("due");
    expect(partStatus(part({ everyDays: 30, sinceMs: 0 }), totals, 31 * DAY).due).toBe("due");
  });

  it("counts from the last service", () => {
    const p = part({ everyHours: 50, sinceAirS: 40 * 3600, sinceFlights: 30 });
    const s = partStatus(p, totals, 0);
    expect(s.hours).toBeCloseTo(5);
    expect(s.flights).toBe(10);
    expect(s.due).toBe("ok");
  });

  it("has no reminder without an interval", () => {
    expect(partStatus(part({}), totals, 0).due).toBe("none");
  });

  it("lists due parts worst first, skipping retired and simulated aircraft", () => {
    const d = book(
      [flight({ airS: 10 * 3600 })],
      [
        aircraft({ parts: [part({ id: "m", everyHours: 10 }), part({ id: "p", everyHours: 11 }), part({ id: "x", everyHours: 100 })] }),
        aircraft({ key: "fc:b", retired: true, parts: [part({ everyHours: 1 })] }),
        aircraft({ key: "sim:x", simulated: true, parts: [part({ everyDays: 1 })] }),
      ],
    );
    const due = dueParts(d, 5 * DAY);
    expect(due.map((x) => [x.part.id, x.status.due])).toEqual([
      ["m", "due"],
      ["p", "soon"],
    ]);
    expect(dueParts(d, 0, "fc:b")).toEqual([]);
  });
});

describe("formatting", () => {
  it("formats times", () => {
    expect(fmtHours(3 * H / 1000 + 1799)).toBe("3:30");
    expect(fmtDuration(27.06)).toBe("0:27");
    expect(fmtDuration(3725)).toBe("1:02:05");
  });

  it("names aircraft by the user's name, else type and serial", () => {
    const type = (c: string) => (c === "copter" ? "Copter" : c);
    expect(aircraftName(aircraft({ name: " Survey 1 " }), type)).toBe("Survey 1");
    expect(aircraftName(aircraft({}), type)).toBe("Copter 513634");
    expect(aircraftName(aircraft({ fcSerial: "", lastSysid: 3 }), type)).toBe("Copter #3");
  });
});

describe("editing", () => {
  it("keeps an interval in flights or days whole", () => {
    expect(["2.5", "10", "", " ", "-3", "0"].map(wholeInterval)).toEqual([2, 10, null, null, 0, 0]);
    expect(wholeInterval("99999999999")).toBe(100_000);
  });

  it("keeps a draft being edited when the book refreshes", () => {
    const a = { name: "A" };
    const b = { name: "B" };
    // Untouched: takes the new copy.
    expect(keepDraft({ name: "A" }, a, b)).toBe(b);
    // Edited: keeps the edit.
    expect(keepDraft({ name: "typed" }, a, b)).toEqual({ name: "typed" });
  });

  it("takes the saved copy after a save, with the ids the core gave", () => {
    const before = { parts: [] as { id: string }[] };
    const sent = { parts: [{ id: "new-1" }] };
    const fresh = { parts: [{ id: "p-1-0" }] };
    expect(keepDraft(sent, before, fresh, sent)).toBe(fresh);
    // Typed on while it was saving: kept.
    const more = { parts: [{ id: "new-1" }, { id: "new-2" }] };
    expect(keepDraft(more, before, fresh, sent)).toBe(more);
  });

  it("leaves removed parts out of the form and of what is due", () => {
    const d = book(
      [flight({ id: "1", airS: 3600 * 20 })],
      [aircraft({ parts: [part({ id: "on", everyHours: 10 }), part({ id: "off", everyHours: 10, removed: true })] })],
    );
    expect(fittedParts(d.aircraft["fc:a"]).map((p) => p.id)).toEqual(["on"]);
    expect(dueParts(d, Date.now()).map((x) => x.part.id)).toEqual(["on"]);
  });
});

describe("flying now", () => {
  const view = (keep: boolean): LogbookView => ({
    data: { ...book([], []), settings: { nightRule: "civil", keepSimulated: keep, operator: "", operatorId: "" } },
    path: null,
    error: null,
    fleet: { "1": "sim:ardupilot/copter/1", "2": "fc:abc" },
    asking: [],
    unsure: [],
    flying: { "1": 5, "2": 7 },
    light: {},
    night: {},
  });
  it("says a simulator's flight isn't logged only while simulated flights aren't kept", () => {
    expect(simNotLogged(view(false), "1")).toBe(true);
    expect(simNotLogged(view(false), 2)).toBe(false);
    expect(simNotLogged(view(true), 1)).toBe(false);
  });
});

describe("editors", () => {
  it("only saves a flight added by hand with both times, landing after take-off", () => {
    expect(flightTimesOk({ takeoffMs: 1, landingMs: 2 })).toBe(true);
    expect(flightTimesOk({ takeoffMs: 2, landingMs: 2 })).toBe(false);
    // An emptied date box reads as NaN.
    expect(flightTimesOk({ takeoffMs: 1, landingMs: NaN })).toBe(false);
    expect(flightTimesOk({ takeoffMs: NaN, landingMs: 2 })).toBe(false);
  });
});
