// Parameter names that changed between ArduPilot releases (4.7 renamed many
// and moved them to SI units: RTL_ALT in cm is RTL_ALT_M in m, SR0_* is
// MAV1_*, ARMING_CHECK is ARMING_SKIPCHK with inverted bits). The table is
// shared with the core, which does the same for reads and writes there:
// core.setParam() accepts either name and converts, so the UI only has to
// read through paramValue()/resolveParam().
import table from "../../../crates/mavcraft-core/src/ardupilot_renames.json";

export type Convert = (v: number) => number;

export interface Alias {
  /** The name on the other ArduPilot release. */
  name: string;
  /** A value in the asked name's unit, in the partner's unit. */
  toPartner: Convert;
  /** A value in the partner's unit, in the asked name's unit. */
  fromPartner: Convert;
  /** Asked-name value = partner value × factor; undefined when the meaning is inverted (ARMING_CHECK). */
  factor?: number;
}

/** Bits ArduPilot's own 4.7 conversion knows about, without the old "all" bit. */
const CHECK_MASK = ((1 << 21) - 1) & ~1;

/** 4.6 ARMING_CHECK (checks to run, bit 0 = all) to 4.7 ARMING_SKIPCHK (checks to skip, -1 = all). */
export const checksToSkip: Convert = (v) => {
  const c = Math.round(v);
  if (c === 0) return -1;
  if (c & 1) return 0;
  return ~c & CHECK_MASK;
};

export const skipToChecks: Convert = (v) => {
  const s = Math.round(v);
  if (s === 0) return 1;
  if (s < 0 || (s & CHECK_MASK) === CHECK_MASK) return 0;
  return ~s & CHECK_MASK;
};

/** 7 significant digits, all a MAVLink float carries: 2500 cm is 25 m, not 24.999999999999996. */
const tidy = (x: number) => (x === 0 || !isFinite(x) ? x : Number(x.toPrecision(7)));

const ALIASES = new Map<string, Alias>();
for (const [o, n, k] of table.renames as [string, string, number][]) {
  ALIASES.set(o, { name: n, toPartner: (v) => tidy(v * k), fromPartner: (v) => tidy(v / k), factor: 1 / k });
  ALIASES.set(n, { name: o, toPartner: (v) => tidy(v / k), fromPartner: (v) => tidy(v * k), factor: k });
}
for (const [o, n] of table.inverted as [string, string][]) {
  ALIASES.set(o, { name: n, toPartner: checksToSkip, fromPartner: skipToChecks });
  ALIASES.set(n, { name: o, toPartner: skipToChecks, fromPartner: checksToSkip });
}

/** The other-release name of `name`, if it was renamed. */
export function paramAlias(name: string): Alias | undefined {
  return ALIASES.get(name);
}

export type Params = Record<string, { value: number } | undefined>;

/**
 * Which parameter the vehicle holds for `name`: the name itself, or (not on
 * PX4) its partner from the other ArduPilot release.
 */
export function resolveParam(params: Params, name: string, firmware?: string | null): { name: string; alias?: Alias } | undefined {
  if (params[name]) return { name };
  if (firmware === "px4") return undefined;
  const a = ALIASES.get(name);
  return a && params[a.name] ? { name: a.name, alias: a } : undefined;
}

/** The value of `name` in that name's unit, whichever ArduPilot release's name the vehicle uses. */
export function paramValue(params: Params, name: string, firmware?: string | null): number | undefined {
  const r = resolveParam(params, name, firmware);
  if (!r) return undefined;
  const v = params[r.name]!.value;
  return r.alias ? r.alias.fromPartner(v) : v;
}
