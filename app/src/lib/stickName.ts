// What a stick channel is called. ArduPilot keeps one set of names for every
// vehicle (RCMAP_ROLL …), but a rover or boat steers with the roll channel
// (Rover/radio.cpp: channel_steer = get_roll_channel()).
import { useTranslation } from "react-i18next";
import type { VehicleClass } from "./core";
import type { StickRole } from "./inUse";
import { useApp } from "./store";

/** The four sticks, in ArduPilot's channel order. */
export const STICKS = ["roll", "pitch", "throttle", "yaw"] as const;

/** The translation key of a stick's name on this vehicle. */
export function stickNameKey(role: StickRole, firmware: string | null | undefined, cls: VehicleClass | null | undefined): string {
  const steers = role === "roll" && firmware === "ardupilot" && (cls === "rover" || cls === "boat");
  return steers ? "setup.motors.ugv.steering" : `setup.radio.role.${role}`;
}

/** The name of a stick on the connected vehicle. */
export function useStickName(): (role: StickRole) => string {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const cls = useApp((s) => s.t?.class);
  return (role) => t(stickNameKey(role, fw, cls));
}
