// Barometric altitude with a QNH, and the baro drift correction a ground
// station can send (Mission Planner's "QNH" and "adjust aircraft baro height").
//
// Uses the ICAO standard atmosphere up to 11 km: h = 44330.8 · (1 − (p/p0)^0.190263),
// where p0 is the sea-level reference pressure: 1013.25 hPa for pressure
// altitude (flight levels), or the local QNH for altitude above mean sea level.

export const STD_HPA = 1013.25;
const K = 44_330.8;
const EXP = 0.190_263;

/** Altitude, m, at pressure `hpa` with sea-level reference `ref` (hPa). NaN for bad input. */
export function baroAltitude(hpa: number, ref = STD_HPA): number {
  if (!(hpa > 0) || !(ref > 0)) return NaN;
  return K * (1 - Math.pow(hpa / ref, EXP));
}

/** A QNH a person could have typed: 850-1100 hPa covers every record. */
export function validQnh(hpa: number): boolean {
  return Number.isFinite(hpa) && hpa >= 850 && hpa <= 1100;
}

/** 29.92 inHg → hPa, for QNH given in inches (US METARs). Values 25-35 are taken as inHg. */
export function qnhToHpa(v: number): number {
  return v >= 25 && v <= 35 ? v * 33.863_886 : v;
}

/**
 * Metres to add to the vehicle's baro altitude (ArduPilot BARO_ALT_OFFSET)
 * after the sea-level pressure changed from `qnhThen` (when the baro was
 * zeroed, usually at takeoff) to `qnhNow`, at the vehicle's pressure `hpa`.
 * Falling pressure makes the baro read too high, so the offset is negative.
 */
export function driftOffset(hpa: number, qnhThen: number, qnhNow: number): number {
  return baroAltitude(hpa, qnhNow) - baroAltitude(hpa, qnhThen);
}
