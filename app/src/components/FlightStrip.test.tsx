import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import type { FleetVehicle, VehicleCommands } from "../lib/core";
import { useUnits } from "../lib/units";
import table from "../lib/vehicleCommands.fixture.json";
import { useFleet } from "../lib/fleet";
import { ActionButton } from "./FleetPanel";
import { FLIGHT_STRIP, FlightStrip, type StripCtx } from "./FlightStrip";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setFocus: async () => {} }) }));

const cmds = (speed: "air" | "ground" | null, speed_modes: string[] = []) => ({ speed, speed_modes }) as unknown as VehicleCommands;
const veh = (sysid: number, p: Partial<FleetVehicle>) => ({ sysid, active: false, armed: true, airborne: true, mode: "GUIDED", groundspeed: 0, ...p }) as FleetVehicle;
const speed = FLIGHT_STRIP.find((i) => i.id === "speed")!;
const panel = (c: StripCtx) => renderToStaticMarkup(<>{speed.panel!({ ctx: c, close: () => {} })}</>);

describe("Change speed on the flight strip", () => {
  it("is shown only when a target can take a speed, and enabled only while one is armed", () => {
    const sub = veh(1, { commands: cmds(null) });
    const copter = veh(2, { commands: cmds("ground"), armed: false });
    expect(speed.shown!({ targets: [sub] })).toBe(false);
    expect(speed.shown!({ targets: [sub, copter] })).toBe(true);
    expect(speed.enabled!({ targets: [sub, copter] })).toBe(false);
    expect(speed.enabled!({ targets: [{ ...copter, armed: true }] })).toBe(true);
  });

  it("says airspeed when every target is a plane", () => {
    const plane = veh(1, { commands: cmds("air") });
    expect(speed.help({ targets: [plane] })).toBe("flightStrip.speedHelpAir");
    expect(speed.help({ targets: [plane, veh(2, { commands: cmds("ground") })] })).toBe("flightStrip.speedHelp");
  });

  it("starts from the fastest armed target and warns about a mode that ignores it", () => {
    const html = panel({
      targets: [
        veh(1, { commands: cmds("ground", ["AUTO", "GUIDED"]), groundspeed: 4 }),
        veh(2, { commands: cmds("ground", ["AUTO", "GUIDED"]), groundspeed: 7.2, mode: "LOITER" }),
        veh(3, { commands: cmds("ground"), groundspeed: 30, armed: false }),
      ],
    });
    expect(html).toContain("Ground speed");
    expect(html).toContain('value="7"');
    expect(html).toContain("Not taken in");
  });

  it("names airspeed for planes, starts from each plane's own airspeed, and has no warning in a mode that takes it", () => {
    // Headwind: 10 m/s over the ground at 20 m/s airspeed.
    const html = panel({ targets: [veh(1, { commands: cmds("air", ["AUTO", "GUIDED"]), groundspeed: 10, airspeed: 20 })] });
    expect(html).toContain("Airspeed");
    expect(html).toContain('value="20"');
    expect(html).not.toContain("Not taken in");
  });

  it("never starts a slow vehicle faster than it goes in a unit with big steps", () => {
    const prev = useUnits.getState().speed;
    useUnits.setState({ speed: "km/h" });
    try {
      const html = panel({ targets: [veh(1, { commands: cmds("ground"), groundspeed: 0.3 })] });
      expect(html).toContain('value="1"');
    } finally {
      useUnits.setState({ speed: prev });
    }
  });
});

describe("Return and Land on the flight strip", () => {
  const strip = (cls: FleetVehicle["class"]) => {
    const { commands } = table.find((r) => r.firmware === "ardupilot" && r.class === cls && r.vtol === "no")!;
    const fleet = { vehicles: [veh(1, { class: cls, firmware: "ardupilot", active: true, commands: commands as unknown as VehicleCommands })], selection: [1] };
    // Server rendering reads zustand's initial state.
    Object.assign(useFleet.getInitialState(), fleet);
    useFleet.setState(fleet);
    return renderToStaticMarkup(<FlightStrip />);
  };

  it("a submarine has one button, Surface, which says it doesn't go home", () => {
    const html = strip("sub");
    expect(html).toContain(">Surface<");
    expect(html).toContain("not back home");
    for (const no of [">RTL<", ">Land<"]) expect(html).not.toContain(no);
  });

  it("the Fleet panel's button says the same", () => {
    const button = (ids: number[]) => renderToStaticMarkup(<ActionButton kind="rtl" icon={null} targets={ids} />);
    strip("sub");
    expect(button([1])).toContain(">Surface<");
    strip("copter");
    expect(button([1])).toContain(">RTL<");
  });

  it("a copter keeps both", () => {
    const html = strip("copter");
    for (const has of [">RTL<", ">Land<"]) expect(html).toContain(has);
  });
});
