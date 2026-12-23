import type { VehicleClass, Vtol } from "./core";
import { QUADPLANE_FRAME_CLASSES } from "./planeSetup";

/** What Setup › Frame offers for a vehicle. The frame parameters and their
 *  values differ per vehicle type: FRAME_CLASS 1 is a Quad on a copter but a
 *  Rover on ArduRover (2 is a Hexa or a Boat), a QuadPlane's lift motors use
 *  Q_FRAME_CLASS / Q_FRAME_TYPE, and ArduSub has FRAME_CONFIG. */
export interface FrameSetup {
  /** The frame class parameter and its values (labels under `setup.<labels>.<v>`).
   *  `live`: the autopilot uses a new value at once (no "Reboot to apply"). */
  cls: { param: string; values: number[]; labels: string; live?: boolean } | null;
  type: { param: string; values: number[]; labels: string } | null;
  /** A QuadPlane's tilt-rotor type (Q_TILT_TYPE); like the frame, read only at boot. */
  tilt?: { param: string; values: number[]; labels: string };
  /** Whether a motor-order diagram applies (multicopter layouts only). */
  diagram: boolean;
}

const COPTER_CLASSES = [0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 12, 14];
const COPTER_TYPES = [0, 1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15, 18, 19];

export function frameSetup(cls: VehicleClass | null | undefined, vtol: Vtol | undefined): FrameSetup {
  switch (cls) {
    case "copter":
      return { cls: { param: "FRAME_CLASS", values: COPTER_CLASSES, labels: "frameClass" }, type: { param: "FRAME_TYPE", values: COPTER_TYPES, labels: "frameType" }, diagram: true };
    case "plane":
      return vtol === "yes"
        ? { cls: { param: "Q_FRAME_CLASS", values: QUADPLANE_FRAME_CLASSES, labels: "frameClass" }, type: { param: "Q_FRAME_TYPE", values: COPTER_TYPES, labels: "frameType" }, tilt: { param: "Q_TILT_TYPE", values: [0, 1, 2, 3], labels: "tiltType" }, diagram: true }
        : { cls: null, type: null, diagram: false };
    case "rover":
    case "boat":
      // ArduRover's FRAME_CLASS has no @RebootRequired: rover/boat/balance bot
      // swap while it runs (the HEARTBEAT type follows). FRAME_TYPE needs one.
      return { cls: { param: "FRAME_CLASS", values: [0, 1, 2, 3], labels: "roverFrameClass", live: true }, type: { param: "FRAME_TYPE", values: [0, 1, 2, 3, 4], labels: "roverFrameType" }, diagram: false };
    case "sub":
      return { cls: { param: "FRAME_CONFIG", values: [0, 1, 2, 3, 4, 5, 6, 7], labels: "subFrame" }, type: null, diagram: false };
    default:
      return { cls: null, type: null, diagram: false };
  }
}

/** The frame class and type values a multicopter motor layout is drawn from. */
export function frameLayoutParams(setup: FrameSetup, params: Record<string, { value: number } | undefined>): { fc: number; ft: number } | null {
  if (!setup.diagram || !setup.cls || !setup.type) return null;
  return { fc: params[setup.cls.param]?.value ?? 0, ft: params[setup.type.param]?.value ?? 0 };
}
