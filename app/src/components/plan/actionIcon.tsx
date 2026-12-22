// An icon for a mission row that is something to do rather than a place to fly to.
import { Camera, Clock, Compass, Gauge, Repeat, Undo2, Video, Zap, type LucideIcon } from "lucide-react";
import type { MissionItem } from "../../lib/core";
import type { ParamDef } from "../../lib/missionCommands";
import { fmtUnit } from "../../lib/units";

const ICONS: Record<number, LucideIcon> = { 20: Undo2, 93: Clock, 112: Clock, 115: Compass, 177: Repeat, 178: Gauge, 203: Camera, 206: Camera, 2000: Camera, 2001: Camera, 2500: Video, 2501: Video };

export function ActionIcon({ command, size }: { command: number; size: number }) {
  const Icon = ICONS[command] ?? Zap;
  return <Icon size={size} />;
}

/** What a row without a height is set to, in a few characters: "12 m/s", "10 s", "→ 3". */
export function rowValue(it: MissionItem, params: (ParamDef | null)[] | undefined): string {
  if (it.command === 177) return `→ ${it.param1} · ${it.param2 < 0 ? "∞" : `${it.param2}×`}`;
  if (it.command === 178) return it.param2 > 0 ? fmtUnit("speed", it.param2, 1) : "";
  const vals = [it.param1, it.param2, it.param3, it.param4];
  const k = params?.findIndex((d, n) => d?.unit && vals[n]) ?? -1;
  if (k < 0) return "";
  const u = params![k]!.unit!;
  return u === "m" ? fmtUnit("alt", vals[k], 0) : `${+vals[k].toFixed(1)}${u === "°" || u === "%" ? u : ` ${u}`}`;
}
