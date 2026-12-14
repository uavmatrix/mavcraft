// PIDs and rates on iNav and Betaflight boards (Setup › Tuning over MSP).
// Setting names and the rate maths follow each firmware's source: iNav
// fc/settings.yaml and flight/pid.c, Betaflight cli/settings.c and fc/rc.c.

export const AXES = ["roll", "pitch", "yaw"] as const;
export type Axis = (typeof AXES)[number];

/** iNav keeps two PID banks; the one in use follows pid_type, or the platform when it is AUTO (flight/pid.c). */
export function inavBank(pidType: string | null | undefined, platform: string | null | undefined): "mc" | "fw" | null {
  if (pidType === "PIFF") return "fw";
  if (pidType === "PID") return "mc";
  if (pidType === "NONE") return null;
  return platform === "AIRPLANE" || platform === "BOAT" || platform === "ROVER" ? "fw" : "mc";
}

/** PID columns per firmware (and iNav bank), as setting name prefixes before "_<axis>". */
export function pidTerms(fw: string | null | undefined, bank: "mc" | "fw" | null): { key: string; prefix: string }[] {
  if (fw === "inav") {
    if (!bank) return [];
    const last = bank === "fw" ? { key: "ff", prefix: "fw_ff" } : { key: "cd", prefix: "mc_cd" };
    return [{ key: "p", prefix: `${bank}_p` }, { key: "i", prefix: `${bank}_i` }, { key: "d", prefix: `${bank}_d` }, last];
  }
  return [
    { key: "p", prefix: "p" },
    { key: "i", prefix: "i" },
    { key: "d", prefix: "d" },
    { key: "dmax", prefix: "d_max" },
    { key: "f", prefix: "f" },
  ];
}

/** Betaflight rate columns, as setting name suffixes after "<axis>_". */
export const BF_RATE_FIELDS = ["rc_rate", "srate", "expo", "rate_limit"] as const;

/** Every setting the page reads (missing ones are hidden). */
export function tuningNames(fw: string | null | undefined): string[] {
  const per = (prefixes: string[]) => prefixes.flatMap((p) => AXES.map((a) => `${p}_${a}`));
  if (fw === "inav") {
    return [
      "pid_type",
      "platform_type",
      "ez_enabled",
      ...per(["mc_p", "mc_i", "mc_d", "mc_cd", "fw_p", "fw_i", "fw_d", "fw_ff"]),
      ...AXES.map((a) => `${a}_rate`),
      "rc_expo",
      "rc_yaw_expo",
      ...AXES.map((a) => `manual_${a}_rate`),
      "manual_rc_expo",
      "manual_rc_yaw_expo",
      "thr_mid",
      "thr_expo",
    ];
  }
  return [...per(["p", "i", "d", "d_max", "f"]), "rates_type", "quickrates_rc_expo", ...AXES.flatMap((a) => BF_RATE_FIELDS.map((f) => `${a}_${f}`)), "thr_mid", "thr_expo"];
}

export interface BfRate {
  type: string;
  rcRate: number;
  srate: number;
  expo: number;
  limit: number;
  /** quickrates_rc_expo ON. */
  quickExpo?: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const SETPOINT_LIMIT = 1998; // SETPOINT_RATE_LIMIT_MAX
const RC_RATE_INCREMENTAL = 14.54;

/** Betaflight's setpoint in °/s for a stick position in -1..1 (fc/rc.c), after rate_limit. */
export function bfRate(r: BfRate, stick: number): number {
  const s = clamp(stick, -1, 1);
  const abs = Math.abs(s);
  let rate: number;
  switch (r.type) {
    case "RACEFLIGHT": {
      const c = (1 + 0.01 * r.expo * (s * s - 1)) * s;
      rate = 10 * r.rcRate * c * (1 + abs * r.srate * 0.01);
      break;
    }
    case "KISS": {
      const curve = r.expo / 100;
      const use = 1 / clamp(1 - abs * (r.srate / 100), 0.01, 1);
      const c = (s ** 3 * curve + s * (1 - curve)) * (r.rcRate / 1000);
      rate = clamp(2000 * use * c, -SETPOINT_LIMIT, SETPOINT_LIMIT);
      break;
    }
    case "ACTUAL": {
      const e = r.expo / 100;
      const expof = abs * (s ** 5 * e + s * (1 - e));
      const center = r.rcRate * 10;
      const stickMovement = Math.max(0, r.srate * 10 - center);
      rate = s * center + stickMovement * expof;
      break;
    }
    case "QUICK": {
      const rcRate = r.rcRate * 2;
      if (rcRate === 0) return 0;
      const maxDps = Math.max(r.srate * 10, rcRate);
      const e = r.expo / 100;
      const sfc = (maxDps / rcRate - 1) / (maxDps / rcRate);
      if (r.quickExpo) {
        const curve = s ** 3 * e + s * (1 - e);
        rate = clamp((curve * rcRate) / clamp(1 - abs * sfc, 0.01, 1), -SETPOINT_LIMIT, SETPOINT_LIMIT);
      } else {
        const curve = abs ** 3 * e + abs * (1 - e);
        rate = clamp((s * rcRate) / clamp(1 - curve * sfc, 0.01, 1), -SETPOINT_LIMIT, SETPOINT_LIMIT);
      }
      break;
    }
    default: {
      // BETAFLIGHT
      let c = s;
      if (r.expo) {
        const e = r.expo / 100;
        c = s * abs ** 3 * e + s * (1 - e);
      }
      let rc = r.rcRate / 100;
      if (rc > 2) rc += RC_RATE_INCREMENTAL * (rc - 2);
      rate = 200 * rc * c;
      if (r.srate) rate *= 1 / clamp(1 - abs * (r.srate / 100), 0.01, 1);
    }
  }
  return clamp(rate, -r.limit, r.limit);
}

/** iNav's rate setting is in tens of °/s (settings.yaml: rate = dps/10). */
export const inavMaxRate = (rate: number) => rate * 10;
