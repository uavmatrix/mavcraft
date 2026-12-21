#!/usr/bin/env python3
"""Collect the messages ArduPilot and PX4 send (STATUSTEXT) from their source,
as patterns for MavCraft's recorded voice: app/src/lib/voice/messages.json.

    git clone --depth 1 https://github.com/ArduPilot/ardupilot.git /tmp/ap
    git clone --depth 1 https://github.com/PX4/PX4-Autopilot.git /tmp/px4
    python3 scripts/voice-messages.py /tmp/ap /tmp/px4

A pattern is a list: strings are said as written, 1 is a number, 2 is a text
(said with its own clip, a mode name or another pattern), 3 a hex value (not
said). "words" are the short texts the source passes in as values. The voice
packs record every literal piece, every whole line and every word
(uavmatrix/mavcraft-plugins voices/gen.py).
"""
import json
import os
import re
import subprocess
import sys
#!/usr/bin/env python3
"""Collect printf-style message formats from ArduPilot / PX4 sources."""


FUNCS = {
    "ap": ["send_text", "GCS_SEND_TEXT", "check_failed", "snprintf", "send_textv", "set_and_send_failure", "report_failure", "arming_failure"],
    "px4": ["mavlink_log_critical", "mavlink_log_emergency", "mavlink_log_warning", "mavlink_log_info", "mavlink_log_error", "mavlink_log_notice", "events::send", "PX4_WARN", "PX4_ERR"],
}
SKIP_DIR = re.compile(r"/(tests?|examples|SITL|AP_HAL_SITL|Tools|benchmark|unittest|gtest|libraries/AP_Scripting/lua|modules/mavlink/mavlink|boards|platforms/posix|simulation|test|mocks?|validation)(/|$)", re.I)

def literals_first_arg(src, i):
    """From the '(' at i: the first string-literal argument at depth 1 (adjacent literals joined)."""
    depth, j, n = 0, i, len(src)
    arg, out, cur = 0, None, None
    while j < n:
        c = src[j]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
            if depth == 0:
                break
        elif c == "," and depth == 1:
            if cur is not None:
                return cur, arg
            arg += 1
        elif c == '"':
            k, s = j + 1, []
            while k < n and src[k] != '"':
                if src[k] == "\\" and k + 1 < n:
                    s.append(src[k:k+2]); k += 2; continue
                s.append(src[k]); k += 1
            lit = "".join(s)
            if depth == 1:
                cur = (cur or "") + lit
            j = k
        elif c == "/" and src[j:j+2] == "//":
            j = src.find("\n", j)
            if j < 0: break
        j += 1
    return cur, arg

def scan(root, funcs, exts=(".cpp", ".h", ".c", ".hpp")):
    # events::send<uint8_t, float>(...) too: template arguments (one level of nesting).
    pat = re.compile(r"(?<![\w.])(?:[\w:>.\-]*?)(%s)\s*(?:<(?:[^<>()]|<[^<>()]*>)*>\s*)?\(" % "|".join(re.escape(f) for f in funcs))
    found = {}
    for d, _, files in os.walk(root):
        rel = os.path.relpath(d, root)
        if SKIP_DIR.search("/" + rel):
            continue
        for f in files:
            if not f.endswith(exts):
                continue
            p = os.path.join(d, f)
            try:
                src = open(p, encoding="utf-8", errors="replace").read()
            except Exception:
                continue
            for m in pat.finditer(src):
                lit, arg = literals_first_arg(src, m.end() - 1)
                if not lit:
                    continue
                fn = m.group(1)
                found.setdefault((fn, lit), os.path.relpath(p, root))
    return found


SPEC = re.compile(r"%%|%[-+ #0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|j|t|L|q)?([diuoxXfFeEgGcsp])|%(?=[^a-zA-Z%]|$)|\{\d+(?::[^}]*)?\}")
ONLY_AP = {"GCS_SEND_TEXT", "send_text", "check_failed", "snprintf", "send_textv"}
ONLY_PX4 = {"mavlink_log_critical", "mavlink_log_emergency", "mavlink_log_warning", "mavlink_log_info", "mavlink_log_error", "mavlink_log_notice", "events::send"}

def unescape(s):
    s = s.replace('\\"', '"').replace("\\n", " ").replace("\\t", " ").replace("\\r", " ").replace("\\\\", "\\")
    return re.sub(r"\s+", " ", s).strip()

def to_pattern(fmt):
    """[('lit', text) | ('num',) | ('txt',)] or None when it isn't a spoken message."""
    out, last = [], 0
    for m in SPEC.finditer(fmt):
        if m.start() > last:
            out.append(("lit", fmt[last:m.start()]))
        tok = m.group(0)
        if tok == "%%":
            out.append(("lit", "%"))
        elif tok.startswith("{"):
            out.append(("num",) if re.search(r":(\.\d|m|s|V|A|%)", tok) else ("txt",))
        elif m.group(1) in ("s", "c", "p"):
            out.append(("txt",))
        elif m.group(1) in ("x", "X"):
            out.append(("hex",))
        else:
            out.append(("num",))
        last = m.end()
    if last < len(fmt):
        out.append(("lit", fmt[last:]))
    # merge adjacent literals
    merged = []
    for p in out:
        if merged and p[0] == "lit" and merged[-1][0] == "lit":
            merged[-1] = ("lit", merged[-1][1] + p[1])
        else:
            merged.append(p)
    return merged

def spoken(fmt, fn):
    if fn not in ONLY_AP | ONLY_PX4:
        return False
    letters = len(re.findall(r"[A-Za-z]", SPEC.sub("", fmt)))
    if letters < 2:
        return False
    if fn == "snprintf":
        if "/" in SPEC.sub("", fmt) and " " not in fmt:
            return False
        if " " not in fmt.strip() and ":" not in fmt:
            return False
        if re.search(r"\.(bin|log|txt|dat|json|lua|bmp|abin|parm|param)\b", fmt, re.I):
            return False
    return True


CODE = {"num": 1, "txt": 2, "hex": 3}

# Formats the source builds at run time, so the scan can't see them.
EXTRA = [
    ["PreArm: ", 2],  # AP_Arming::check_failed wraps every check's text
    ["Arm: ", 2],
]


def collect(ap, px4):
    pats = {}
    for which, root in (("ap", ap), ("px4", px4)):
        for (fn, raw), _file in sorted(scan(root, FUNCS[which]).items()):
            fmt = unescape(raw)
            if not fmt or not spoken(fmt, fn):
                continue
            p = [t[1] if t[0] == "lit" else CODE[t[0]] for t in to_pattern(fmt)]
            p = [x for x in p if x != ""]
            key = json.dumps(p)
            pats.setdefault(key, p)
    for p in EXTRA:
        pats.setdefault(json.dumps(p), p)
    # Longest literal text first: the most specific pattern wins.
    return sorted(pats.values(), key=lambda p: (-sum(len(x) for x in p if isinstance(x, str)), json.dumps(p)))


# Short texts the source passes in as values (%s): reasons, states, sensor and
# mode names ("SmartRTL deactivated: %s" -> "bad position").
LIT = re.compile(r'"((?:[^"\\\n]|\\.){2,40})"')
NOT_TEXT = re.compile(r"(AP_GROUPINFO\w*|AP_SUBGROUP\w*|ASSIGN_PARAM|PARAM_\w+|GSCALAR|GGROUP|GOBJECT\w*|AP_PARAMDEFV|LOG_\w+|Write\w*|#include|log_write|PSTR|DEFINE_\w+|\.name\s*=|open\(|printf\(|DEV_PRINTF|Debug\(|debug\(|AP_HAL::panic|INTERNAL_ERROR|lua_|luaL_)\s*\(?[^;]*$")
LOG_FMT = re.compile(r"[QBHIbhiLlfdnNzZcCeEMaq#\-]{3,}")
VOCAB_DIRS = ["libraries", "ArduCopter", "ArduPlane", "Rover", "ArduSub", "Blimp", "AntennaTracker"]


def word_ok(s):
    if re.search(r"[%\\/{},#<>()\[\]=;|`$@^*~]|__", s):
        return False
    if re.search(r"\.(bin|log|txt|dat|json|lua|bmp|abin|parm|param|apj|cpp|h)\b", s, re.I):
        return False
    if " " in s:
        return re.search(r"[A-Za-z]{3}", s) is not None
    if LOG_FMT.fullmatch(s) or re.fullmatch(r"[A-Z0-9_]+", s) and "_" in s or re.fullmatch(r"[a-z0-9_]+", s) and "_" in s:
        return False
    return re.fullmatch(r"[A-Za-z][A-Za-z0-9\-]{2,15}", s) is not None


def vocabulary(ap):
    out = set()
    for sub in VOCAB_DIRS:
        root = os.path.join(ap, sub)
        for d, _, files in os.walk(root):
            if SKIP_DIR.search("/" + os.path.relpath(d, ap)):
                continue
            for f in files:
                if not f.endswith((".cpp", ".h")):
                    continue
                for line in open(os.path.join(d, f), encoding="utf-8", errors="replace"):
                    if line.lstrip().startswith(("//", "*", "#")) or NOT_TEXT.search(line.split('"')[0]):
                        continue
                    for m in LIT.finditer(line):
                        w = m.group(1).strip()
                        if word_ok(w):
                            out.add(w)
    return sorted(out)


def head(root):
    return subprocess.run(["git", "-C", root, "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()


if __name__ == "__main__":
    ap, px4 = sys.argv[1], sys.argv[2]
    out = os.path.join(os.path.dirname(__file__), "../app/src/lib/voice/messages.json")
    data = {
        "//": "Generated by scripts/voice-messages.py from ArduPilot and PX4 source: don't edit.",
        "ardupilot": head(ap),
        "px4": head(px4),
        "patterns": collect(ap, px4),
        "words": vocabulary(ap),
    }
    with open(out, "w") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(f"{len(data['patterns'])} patterns, {len(data['words'])} words -> {os.path.relpath(out)}")
