// The Plan view's mission preview against a real flight: ArduCopter SITL flies
// the survey grid from survey.fixture.json to its RTL landing and
// crates/mavcraft-core/tests/ardupilot_sitl_survey.rs records where it was
// every 250 ms (position, height, heading, mission row). The preview's track
// must lie on that path, name the rows in the order the copter flew them, reach
// each row about when the copter did, and point the nose the way it pointed.
// Skips unless MAVCRAFT_MISSION_STATS_DUMP names the folder with survey-flight.json.
import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { distanceM } from "./geo";
import { missionStats, newTrack, vehicleSpeeds } from "./missionStats";
import { trackHeadings, yawRule } from "./missionPreview";

const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_MISSION_STATS_DUMP;
const fsModule: string = "node:fs";

interface Sample {
  t: number;
  lat: number;
  lon: number;
  alt: number;
  heading: number;
  wp: number;
}
interface Flight {
  mission: MissionItem[];
  startAlt: number;
  seconds: number;
  params: Record<string, number>;
  path: Sample[];
}

describe.skipIf(!dir)("mission preview on ArduCopter SITL", () => {
  it("follows the survey the copter flew", async () => {
    const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
    const f = JSON.parse(fs.readFileSync(`${dir}/survey-flight.json`, "utf8")) as Flight;
    const params = Object.fromEntries(Object.entries(f.params).map(([k, value]) => [k, { value }]));
    const v = vehicleSpeeds(params, "ardupilot", "copter");
    const tr = newTrack();
    const s = missionStats(f.mission, { ...v.model, cruise: v.cruise! }, { startAlt: f.startAlt, track: tr })!;
    const pts = tr.points;
    const heads = trackHeadings(tr, yawRule(params, "ardupilot", "copter"));
    expect(pts[pts.length - 1].t).toBeCloseTo(s.time.total, 6);
    expect(f.path.length).toBeGreaterThan(100);

    // On the route: every position the copter reported is within 3 m of the preview's path.
    const lat0 = pts[0].lat;
    const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    const xy = (la: number, lo: number) => [(lo - pts[0].lon) * kx, (la - lat0) * 111320];
    const toSeg = (p: number[], a: number[], b: number[]) => {
      const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
      const l = dx * dx + dy * dy;
      const u = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
      return Math.hypot(a[0] + u * dx - p[0], a[1] + u * dy - p[1]);
    };
    const segs = pts.slice(1).map((b, i) => [xy(pts[i].lat, pts[i].lon), xy(b.lat, b.lon)]);
    let off = 0;
    for (const p of f.path) {
      const q = xy(p.lat, p.lon);
      off = Math.max(off, Math.min(...segs.map(([a, b]) => toSeg(q, a, b))));
    }
    console.log(`farthest from the preview's path: ${off.toFixed(2)} m`);
    expect(off).toBeLessThan(3);

    // The same rows in the same order, each reached within 10 % of the flight time of when the copter got there.
    const flown: { wp: number; t: number }[] = [];
    for (const p of f.path) if (!flown.length || flown[flown.length - 1].wp !== p.wp) flown.push({ wp: p.wp, t: p.t });
    const planned: { wp: number; t: number }[] = [];
    for (const p of pts) if (!planned.length || planned[planned.length - 1].wp !== p.seq) planned.push({ wp: p.seq, t: p.t });
    // The recording starts with the takeoff done (row 0 or 1 still current).
    const rows = (l: { wp: number }[]) => l.map((r) => r.wp).filter((w) => w > 1);
    expect(rows(planned)).toEqual(rows(flown));
    for (const r of flown.filter((r) => r.wp > 1)) {
      const p = planned.find((q) => q.wp === r.wp)!;
      console.log(`row ${r.wp}: flown at ${r.t.toFixed(1)} s, preview ${p.t.toFixed(1)} s`);
      expect(Math.abs(p.t - r.t)).toBeLessThan(0.1 * f.seconds);
    }

    // Heading along each leg (ArduCopter WP_YAW_BEHAVIOR): within 10° once the
    // copter has settled on the leg (4 s in) and before it turns for the next (2.5 s out).
    const switches = flown.map((r) => r.t);
    let worst = 0;
    let since = 0;
    let row = -1;
    for (const p of f.path) {
      if (p.wp !== row) [row, since] = [p.wp, p.t];
      const next = switches.find((t) => t > p.t) ?? Infinity;
      if (p.t - since < 4 || next - p.t < 2.5 || p.alt < 2) continue;
      let j = pts.findIndex((q) => q.seq === p.wp && q.phase !== "climb");
      if (j < 0) continue;
      while (j < pts.length - 1 && distanceM(pts[j].lat, pts[j].lon, pts[j + 1].lat, pts[j + 1].lon) < 0.3) j++;
      worst = Math.max(worst, Math.abs(((heads[j] - p.heading + 540) % 360) - 180));
    }
    console.log(`largest heading difference along the legs: ${worst.toFixed(1)}°`);
    expect(worst).toBeLessThan(10);
  });
});
