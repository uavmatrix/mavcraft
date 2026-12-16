// Test data for the logbook tests.
import type { Aircraft, Flight, LogbookData, Part } from "./logbook";

export function flight(over: Partial<Flight>): Flight {
  return {
    id: "f",
    aircraft: "fc:a",
    sysid: 1,
    pilot: "Kari",
    armMs: 0,
    disarmMs: 0,
    takeoffMs: 0,
    landingMs: 0,
    airS: 600,
    takeoff: { lat: 60, lon: 10 },
    landing: { lat: 60, lon: 10 },
    maxAltM: 40,
    maxDistM: 200,
    distanceM: 900,
    maxSpeed: 8,
    gapS: 0,
    ended: "disarmed",
    tlog: null,
    site: "",
    vlos: "",
    authorisation: "",
    activity: "",
    remarks: "",
    occurrence: "",
    simulated: false,
    manual: false,
    ...over,
  };
}

export function part(over: Partial<Part>): Part {
  return { id: "p", name: "", kind: "motor", serial: "", everyHours: null, everyFlights: null, everyDays: null, sinceMs: 0, sinceAirS: 0, sinceFlights: 0, ...over };
}

export function aircraft(over: Partial<Aircraft>): Aircraft {
  return {
    key: "fc:a",
    name: "",
    firmware: "ardupilot",
    class: "copter",
    mavType: 2,
    fcSerial: "30003a000d513634",
    model: "",
    serial: "",
    registration: "",
    baseAirS: 0,
    baseFlights: 0,
    firstSeenMs: 0,
    lastSysid: 1,
    retired: false,
    simulated: false,
    parts: [],
    ...over,
  };
}

export function book(flights: Flight[], a: Aircraft[]): LogbookData {
  return {
    version: 1,
    pilot: "Kari",
    pilots: [{ name: "Kari", licence: "NOR-RP-123" }],
    aircraft: Object.fromEntries(a.map((x) => [x.key, x])),
    flights,
    records: [],
    sites: [],
    settings: { nightRule: "civil", keepSimulated: true, operator: "Acme Survey", operatorId: "NOR87astrdge12k8" },
  };
}
