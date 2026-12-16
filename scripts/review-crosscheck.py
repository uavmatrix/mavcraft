#!/usr/bin/env python3
"""Read a DataFlash log with pymavlink and print what MavCraft's parser must agree
with, as JSON: message counts per type, and the count, sum, first and last of
a few fields. Used by the SITL test (crates/mavcraft-core/tests/ardupilot_sitl.rs)
to check mavcraft_core::review against an independent reader on a real log.

Usage: review-crosscheck.py LOG.BIN
"""
import json
import sys

from pymavlink import DFReader

FIELDS = {
    "ATT": ["Roll", "Pitch", "Yaw"],
    "GPS": ["Lat", "Lng", "Alt", "NSats"],
    "BAT": ["Volt"],
    "VIBE": ["VibeZ"],
    "RCOU": ["C1", "C3"],
    "BARO": ["Alt"],
}

log = DFReader.DFReader_binary(sys.argv[1], zero_time_base=True)
counts = {}
fields = {}
while True:
    m = log.recv_msg()
    if m is None:
        break
    name = m.get_type()
    if name in ("FMT", "FMTU", "BAD_DATA"):
        continue
    counts[name] = counts.get(name, 0) + 1
    want = FIELDS.get(name)
    if not want:
        continue
    # First instance only, as the MavCraft side reads NAME[0].
    inst = getattr(m, "I", getattr(m, "Instance", getattr(m, "Inst", getattr(m, "IMU", 0))))
    if inst not in (0, None):
        continue
    for f in want:
        v = getattr(m, f, None)
        if v is None:
            continue
        s = fields.setdefault(f"{name}.{f}", {"n": 0, "sum": 0.0, "first": v, "last": v})
        s["n"] += 1
        s["sum"] += float(v)
        s["last"] = v
json.dump({"counts": counts, "fields": fields}, sys.stdout)
