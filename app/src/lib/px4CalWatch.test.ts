import { describe, expect, it } from "vitest";
import { PX4_CAL_IDLE, type Px4CalState } from "./px4";
import { ENDED_MS, MAV_STATE_CALIBRATING, NO_START_MS, px4CalWatchStep, WATCH_IDLE, type Px4CalWatch } from "./px4CalWatch";

const STANDBY = 3;
const starting: Px4CalState = { ...PX4_CAL_IDLE, status: "starting", sensor: "baro" };
const running: Px4CalState = { ...PX4_CAL_IDLE, status: "running", sensor: "baro" };

/** Run the watch over [ms, system_status] samples; the verdicts in order. */
function feed(cal: Px4CalState, samples: [number, number | undefined][]) {
  let w: Px4CalWatch = WATCH_IDLE;
  const out: (string | null)[] = [];
  for (const [t, sys] of samples) {
    const r = px4CalWatchStep(cal, w, sys, t);
    w = r.w;
    out.push(r.verdict);
  }
  return out;
}

describe("px4CalWatchStep", () => {
  it("does nothing while no calibration runs", () => {
    expect(px4CalWatchStep(PX4_CAL_IDLE, { since: 5, sawCal: true, offSince: 1 }, STANDBY, 1e6)).toEqual({ w: WATCH_IDLE, verdict: null });
  });

  it("says a calibration never started when the vehicle never calibrates", () => {
    expect(feed(starting, [[1000, STANDBY], [3000, STANDBY], [1000 + NO_START_MS, STANDBY]])).toEqual([null, null, "noStart"]);
  });

  it("shows it running when the vehicle calibrates but its first text was lost", () => {
    expect(feed(starting, [[1000, MAV_STATE_CALIBRATING], [1000 + NO_START_MS, MAV_STATE_CALIBRATING]])).toEqual([null, "running"]);
  });

  it("keeps waiting for a long calibration the vehicle still runs", () => {
    expect(feed(running, [[0, MAV_STATE_CALIBRATING], [600_000, MAV_STATE_CALIBRATING]])).toEqual([null, null]);
  });

  it("ends a calibration the vehicle left without a result (restart, lost text)", () => {
    expect(feed(running, [[0, MAV_STATE_CALIBRATING], [1000, STANDBY], [1000 + ENDED_MS - 1, STANDBY], [1000 + ENDED_MS, STANDBY]])).toEqual([null, null, null, "ended"]);
  });

  it("ends a running calibration even when no heartbeat caught the calibrating state", () => {
    expect(feed(running, [[0, STANDBY], [ENDED_MS - 1, STANDBY], [ENDED_MS, STANDBY]])).toEqual([null, null, "ended"]);
  });

  it("waits out the vehicle's short standby gap after done, and telemetry gaps", () => {
    // Back to calibrating before ENDED_MS: not ended.
    expect(feed(running, [[0, MAV_STATE_CALIBRATING], [1000, STANDBY], [3000, MAV_STATE_CALIBRATING], [9000, undefined], [20000, MAV_STATE_CALIBRATING]])).toEqual([null, null, null, null, null]);
  });
});
