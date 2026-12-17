#!/usr/bin/env python3
"""Build the app's bundled PX4 metadata from a PX4-Autopilot checkout.

Reads (as data, never executes) the module.yaml parameter definitions and the
airframe headers of a PX4 release, and writes two compact JSON files the app
loads lazily when it talks to a PX4 vehicle:

  app/src/lib/px4/params.json    parameter metadata (like PX4's parameters.json)
  app/src/lib/px4/airframes.json airframes for SYS_AUTOSTART, with rotor layout

PX4 is BSD-3-Clause; the metadata keeps its descriptions verbatim.

Usage: python3 -I scripts/px4-metadata.py <PX4-Autopilot dir> <tag>
"""

import json
import os
import re
import sys

import yaml

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app", "src", "lib", "px4")

TYPES = {"int32": "i", "float": "f", "boolean": "b", "enum": "e", "bitmask": "m"}


def num(v):
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, (int, float)):
        return v
    try:
        f = float(v)
        return int(f) if f.is_integer() else f
    except (TypeError, ValueError):
        return None


def clean(s):
    if s is None:
        return None
    s = re.sub(r"[ \t]+", " ", str(s)).strip()
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s or None


def sub_i(v, i, n):
    if isinstance(v, str):
        return v.replace("${i}", str(i)).replace("${n}", str(n))
    return v


def expand(name, d):
    count = d.get("num_instances", 1) if "${i}" in name else 1
    start = d.get("instance_start", 0)
    for k in range(count):
        i = start + k
        yield name.replace("${i}", str(i)), i, k


def entry(name, d, group, i, k):
    desc = d.get("description") or {}
    t = TYPES.get(d.get("type"))
    if t is None:
        return None
    e = {"g": group, "t": t}
    s = clean(sub_i(desc.get("short"), i, k))
    if s:
        e["s"] = s
    lng = clean(sub_i(desc.get("long"), i, k))
    if lng and lng != s:
        e["l"] = lng[:600]
    dflt = d.get("default")
    if isinstance(dflt, list):
        dflt = dflt[k] if k < len(dflt) else dflt[-1]
    dflt = num(dflt)
    if dflt is not None:
        e["d"] = dflt
    for key, short in (("min", "min"), ("max", "max"), ("increment", "inc")):
        v = num(d.get(key))
        if v is not None:
            e[short] = v
    if d.get("decimal") is not None:
        e["dec"] = int(d["decimal"])
    if d.get("unit"):
        e["u"] = str(d["unit"])
    if d.get("reboot_required"):
        e["r"] = 1
    if d.get("volatile"):
        e["vol"] = 1
    if d.get("category") == "Developer":
        e["adv"] = 1
    if t == "e" and isinstance(d.get("values"), dict):
        e["v"] = {str(num(k2)): clean(sub_i(v, i, k)) for k2, v in d["values"].items()}
    if t == "m" and isinstance(d.get("bit"), dict):
        e["b"] = {str(num(k2)): clean(sub_i(v, i, k)) for k2, v in d["bit"].items()}
    return e


def output_functions(src):
    with open(os.path.join(src, "src/lib/mixer_module/output_functions.yaml")) as f:
        y = yaml.safe_load(f)["functions"]
    out = {}
    for grp in ("common", "pwm_fmu"):
        for name, v in (y.get(grp) or {}).items():
            label = name.replace("_", " ")
            if isinstance(v, int):
                out[str(v)] = label
            elif isinstance(v, dict) and "start" in v:
                count = v.get("count", 1)
                for j in range(count):
                    out[str(v["start"] + j)] = f"{label} {j + 1}" if count > 1 else label
    return out


def actuator_params(src, params, funcs):
    """The PWM output parameters PX4 generates per board. We describe the
    common MAIN (FMU) and AUX outputs, 16 channels each."""
    for prefix, label in (("PWM_MAIN", "MAIN"), ("PWM_AUX", "AUX")):
        for n in range(1, 17):
            g = "Actuator Outputs"
            params[f"{prefix}_FUNC{n}"] = {"g": g, "t": "i", "s": f"{label} {n} output function", "d": 0, "v": funcs, "r": 0}
            params[f"{prefix}_MIN{n}"] = {"g": g, "t": "i", "s": f"{label} {n} minimum value", "u": "us", "min": 800, "max": 1400, "d": 1000}
            params[f"{prefix}_MAX{n}"] = {"g": g, "t": "i", "s": f"{label} {n} maximum value", "u": "us", "min": 1600, "max": 2200, "d": 2000}
            params[f"{prefix}_DIS{n}"] = {"g": g, "t": "i", "s": f"{label} {n} disarmed value", "u": "us", "min": 800, "max": 2200, "d": 1000}
            params[f"{prefix}_FAIL{n}"] = {"g": g, "t": "i", "s": f"{label} {n} failsafe value", "u": "us", "min": 800, "max": 2200, "d": 0}
            del params[f"{prefix}_FUNC{n}"]["r"]
        timer = timer_param(src)
        if prefix == "PWM_MAIN" and timer:
            for g in range(4):
                params[f"PWM_MAIN_TIM{g}"] = {**timer, "s": f"Output protocol for timer group {g}"}
        params[f"{prefix}_REV"] = {
            "g": "Actuator Outputs", "t": "m", "s": f"Reverse {label} output range",
            "b": {str(b): f"{label} {b + 1}" for b in range(16)}, "d": 0,
        }


def timer_param(src):
    """PWM_MAIN_TIMn: the output protocol (PWM rate, OneShot, DShot) per timer group."""
    with open(os.path.join(src, "src/drivers/pwm_out/module.yaml")) as f:
        y = yaml.safe_load(f)
    for grp in y.get("actuator_output", {}).get("output_groups", []):
        t = grp.get("pwm_timer_param")
        if t and isinstance(t.get("values"), dict):
            return {
                "g": "Actuator Outputs", "t": "e", "d": num(t.get("default")), "r": 1,
                "v": {str(num(k)): clean(v) for k, v in t["values"].items()},
            }
    return None


def airframes(src):
    out = []
    d = os.path.join(src, "ROMFS/px4fmu_common/init.d/airframes")
    for fn in sorted(os.listdir(d)):
        m = re.match(r"^(\d+)_", fn)
        if not m or "." in fn:
            continue
        meta, rotors = {}, {}
        with open(os.path.join(d, fn), errors="replace") as f:
            for line in f:
                h = re.match(r"^#\s*@(\w+)\s+(.*)$", line)
                if h:
                    meta.setdefault(h.group(1), h.group(2).strip())
                r = re.match(r"^param set-default CA_ROTOR(\d+)_(PX|PY|KM)\s+(-?[\d.]+)", line)
                if r:
                    rotors.setdefault(int(r.group(1)), {})[r.group(2)] = float(r.group(3))
                c = re.match(r"^param set-default CA_ROTOR_COUNT\s+(\d+)", line)
                if c:
                    meta["_rotors"] = int(c.group(1))
        if "name" not in meta or meta.get("class") in (None, "Simulation"):
            continue
        a = {"id": int(m.group(1)), "name": meta["name"], "type": meta.get("type", ""), "class": meta["class"]}
        if rotors and meta.get("_rotors"):
            a["rotors"] = [
                # x forward, y right, ccw when the moment coefficient is positive (PX4 default 0.05)
                [round(rotors[i].get("PX", 0), 3), round(rotors[i].get("PY", 0), 3), 1 if rotors[i].get("KM", 0.05) > 0 else 0]
                for i in range(meta["_rotors"])
                if i in rotors
            ]
        out.append(a)
    # Some simulator ids are also real airframes on a flight controller
    # (4001 Generic Quadcopter, Gazebo x500 in SITL): the real one wins.
    seen = {a["id"] for a in out}
    class_of_type = {a["type"]: a["class"] for a in out if a["type"]}
    for a in sim_airframes(src):
        # A type real airframes share (Autogyro, Free-Flyer...) says the class
        # better than the defaults file a simulator airframe starts from (TF-G1
        # starts from the fixed-wing defaults but is an autogyro).
        if a["type"] in class_of_type:
            a["class"] = class_of_type[a["type"]]
        elif a["class"] == "Simulation":
            a["class"] = "Rover" if "Boat" in a["name"] else "Simulation"
        if a["id"] not in seen:
            seen.add(a["id"])
            out.append(a)
    return out


# The simulator airframes (SITL, SIH, Gazebo) live apart from the real ones.
# They are listed only so a vehicle running one shows its name; the picker
# hides them ("sim": 1).
SIM_CLASS = {"mc": "Copter", "fw": "Plane", "vtol": "VTOL", "rover": "Rover", "uuv": "Underwater Robot", "airship": "Airship"}


def sim_airframes(src):
    out = []
    d = os.path.join(src, "ROMFS/px4fmu_common/init.d-posix/airframes")
    for fn in sorted(os.listdir(d)):
        m = re.match(r"^(\d+)_", fn)
        if not m or "." in fn:
            continue
        meta, cls = {}, None
        with open(os.path.join(d, fn), errors="replace") as f:
            for line in f:
                h = re.match(r"^#\s*@(\w+)\s+(.*)$", line)
                if h:
                    meta.setdefault(h.group(1), h.group(2).strip())
                c = re.search(r"rc\.(\w+?)_defaults", line)
                if c and cls is None:
                    cls = SIM_CLASS.get(c.group(1))
        if "name" not in meta:
            continue
        typ = meta.get("type", "")
        if cls is None:
            # Variants that source another airframe: go by the type.
            cls = "Rover" if "Rover" in typ else "Copter" if "rotor" in typ else "Simulation"
        out.append({"id": int(m.group(1)), "name": meta["name"], "type": typ, "class": cls, "sim": 1})
    return out


def main():
    src, tag = sys.argv[1], sys.argv[2]
    params = {}
    for root, _, files in os.walk(os.path.join(src, "src")):
        for fn in files:
            if not fn.endswith(".yaml"):
                continue
            try:
                with open(os.path.join(root, fn)) as f:
                    y = yaml.safe_load(f)
            except yaml.YAMLError:
                continue
            if not isinstance(y, dict) or not isinstance(y.get("parameters"), list):
                continue
            for grp in y["parameters"]:
                group = grp.get("group", "Miscellaneous")
                for name, d in (grp.get("definitions") or {}).items():
                    if not isinstance(d, dict):
                        continue
                    for full, i, k in expand(name, d):
                        e = entry(full, d, group, i, k)
                        if e:
                            params[full] = e
    actuator_params(src, params, output_functions(src))
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "params.json"), "w") as f:
        json.dump({"px4": tag, "params": dict(sorted(params.items()))}, f, separators=(",", ":"), ensure_ascii=False)
    frames = airframes(src)
    with open(os.path.join(OUT, "airframes.json"), "w") as f:
        json.dump({"px4": tag, "airframes": frames}, f, separators=(",", ":"), ensure_ascii=False)
    print(f"{len(params)} parameters, {len(frames)} airframes from PX4 {tag}")


if __name__ == "__main__":
    main()
