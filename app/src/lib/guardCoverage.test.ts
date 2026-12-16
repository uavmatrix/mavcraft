import { describe, expect, it } from "vitest";

// Every UI path that arms, disarms, changes mode, takes off, starts a
// mission, starts compass-motor calibration, sets a relay, runs an RC aux
// function, erases a camera card or cuts a
// balloon down must ask first: through guard() (lib/safety.ts) or a confirm
// control (ConfirmButton's onConfirm, SlideToConfirm). This sweep fails when
// a new call to one of those commands appears without one, so a button added
// later can't skip the confirmation by accident.

const sources = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts", "!../**/*.test.tsx", "!./core.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const RISKY = /\bcore\.(arm|armAndTakeoff|armAndStartMission|setMode|takeoff|startMission|missionStartNow|missionContinueAt|compassMotStart|setRelay|auxFunction|followStart|formationStart|cameraFormat|flightRelease|goAround)\(|\bscripting\.restart\(/;

/**
 * Calls checked another way, each with how. The count must match, so a new
 * call in these files needs a look too.
 */
const REVIEWED: Record<string, { calls: number; why: string }> = {
  // doArm() runs only from the SlideToConfirm arm/disarm slider.
  "../components/VehicleActions.tsx": { calls: 1, why: "SlideToConfirm" },
  // sendButton() wraps every action in guarded(); buttonSend.test.ts checks it.
  "./buttonSend.ts": { calls: 8, why: "guarded() in sendButton" },
  // Relay and aux rows send inside guard(), a line above the call.
  "../components/OutputsDrawer.tsx": { calls: 2, why: "guard() in RelayRow and AuxRow send" },
  // startFollowing() sends through guarded() with the follow vehicle's armed state.
  "./follow.ts": { calls: 1, why: "guarded() in startFollowing" },
  // startFormation() runs only from the formation dialog's SlideToConfirm.
  "./formation.ts": { calls: 1, why: "SlideToConfirm in FormationDialog" },
  // CutdownSection's fire() runs only from its SlideToConfirm.
  "../components/FlightTools.tsx": { calls: 1, why: "SlideToConfirm" },
};

function unguarded(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [file, text] of Object.entries(sources)) {
    const lines = text.split("\n").filter((l) => RISKY.test(l));
    const bad = lines.filter((l) => !/\bguard\(|onConfirm=/.test(l));
    if (bad.length) out[file] = bad.map((l) => l.trim());
  }
  return out;
}

describe("vehicle commands from the UI", () => {
  it("found the sources to check", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(Object.values(sources).some((t) => RISKY.test(t))).toBe(true);
  });

  it("arm, mode, takeoff and mission always ask first", () => {
    const found = unguarded();
    for (const [file, r] of Object.entries(REVIEWED)) {
      expect(found[file]?.length ?? 0, `${file} (${r.why})`).toBe(r.calls);
      delete found[file];
    }
    expect(found).toEqual({});
  });
});
