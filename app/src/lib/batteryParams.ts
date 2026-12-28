// ArduPilot lists a battery's thresholds and failsafe actions only while its
// monitor is on: switching BATT_MONITOR on adds them at once, but a ground
// station that doesn't ask again never hears of them. What belongs to the
// monitor's own driver (pins and scales) is added when the autopilot starts.
import { useEffect } from "react";
import { readNewParams } from "./actions";
import { core } from "./core";
import { useApp } from "./store";

const ADDED = ["CAPACITY", "LOW_TIMER", "FS_VOLTSRC", "LOW_VOLT", "LOW_MAH", "CRT_VOLT", "CRT_MAH", "FS_LOW_ACT", "FS_CRT_ACT", "ARM_VOLT", "ARM_MAH", "OPTIONS"];

type Params = Record<string, { value: number } | undefined>;

/** The monitor is on, but what it added on the vehicle hasn't been read. */
export const monitorUnread = (params: Params, prefix: string) => (params[`${prefix}_MONITOR`]?.value ?? 0) > 0 && params[`${prefix}_LOW_VOLT`] === undefined;

/** Monitors whose thresholds a full download didn't bring either (firmware
 *  that names them otherwise): asking again would only download once more. */
const without = new Set<string>();

/** Read what switching on the monitor `prefix` ("BATT", "BATT2") added. */
export async function readMonitorParams(prefix: string) {
  const s = useApp.getState();
  const key = `${s.paramsOf}:${prefix}:${s.params[`${prefix}_MONITOR`]?.value}`;
  if (without.has(key)) return;
  const got = await readNewParams(
    ADDED.map((p) => `${prefix}_${p}`),
    [`${prefix}_LOW_VOLT`],
  );
  if (got !== "missing") return;
  without.add(key);
  // Not asked after all: the next look at the page may try again.
  await core.refreshParams().catch(() => without.delete(key));
}

/** Keep the settings of the monitor `prefix` complete on the page shown. */
export function useMonitorParams(prefix: string) {
  const unread = useApp((s) => s.t?.firmware === "ardupilot" && !s.paramProgress && monitorUnread(s.params, prefix));
  useEffect(() => {
    if (unread) void readMonitorParams(prefix);
  }, [unread, prefix]);
}
