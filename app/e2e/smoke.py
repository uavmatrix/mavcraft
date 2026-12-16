"""UI smoke test: the real app (debug build + vite dev server) driven over
WebDriver (tauri-driver + WebKitWebDriver) against an ArduPilot SITL vehicle.

It visits every view, Setup page, Tools page and drawer and fails on a UI
crash, an uncaught error, console.error or text like "NaN"/"undefined" on
screen. With --fly it also flies the vehicle through the UI: a parameter
written in the Params view, Guided, slide to arm, Takeoff, Altitude in the
flight controls, mission write and read back in the Plan view, Start
mission, Pause and Continue in the flight controls, Return, landing, the onboard log list in Tools, and a replay of the
flight's telemetry log that must give every live link back when it closes.

Needs: Xvfb on $DISPLAY, `tauri-driver` on :4444, `npx vite` on :1420 and
the vehicle on the --url. See the app-smoke job in .github/workflows/sitl.yml.
"""
import argparse, json, math, os, re, sys, time
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.common.options import ArgOptions

ap = argparse.ArgumentParser()
ap.add_argument("--name", required=True)
ap.add_argument("--kind", required=True, choices=["copter", "plane", "rover", "boat", "sub", "other"])
ap.add_argument("--url", default="tcp:127.0.0.1:5760")
ap.add_argument("--app", default=os.path.join(os.path.dirname(__file__), "../../target/debug/mavcraft"))
ap.add_argument("--out", default=os.environ.get("RUNNER_TEMP", "/tmp") + "/mavcraft-smoke")
ap.add_argument("--fly", action="store_true")
a = ap.parse_args()
OUT = os.path.join(a.out, a.name)
os.makedirs(OUT, exist_ok=True)

opts = ArgOptions()
opts.set_capability("tauri:options", {"application": os.path.abspath(a.app)})
opts.set_capability("browserName", "wry")
d = webdriver.Remote("http://127.0.0.1:4444", options=opts)
d.set_script_timeout(120)
R = {"name": a.name, "errors": [], "steps": [], "toasts": []}

HOOK = r"""
if (!window.__mc) {
  window.__mc = {errs: [], where: ''};
  const push = (k, m) => window.__mc.errs.push({k, m: String(m).slice(0, 800), at: window.__mc.where});
  const ce = console.error.bind(console);
  console.error = (...x) => { push('console.error', x.map(v => v && v.stack ? v.stack : (typeof v === 'object' ? JSON.stringify(v) : v)).join(' ')); ce(...x); };
  window.addEventListener('error', e => push('error', (e.error && e.error.stack) || e.message));
  window.addEventListener('unhandledrejection', e => push('rejection', (e.reason && (e.reason.stack || e.reason.message)) || e.reason));
}"""

# Text that should never be on screen: unformatted values and raw i18n keys.
BAD_TEXT = r"""
const out = [], seen = new Set();
const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
while ((n = w.nextNode())) {
  const el = n.parentElement; if (!el || el.closest('script,style,textarea,pre,code,[data-no-text-check]')) continue;
  if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
  const t = n.textContent.trim(); if (!t || seen.has(t)) continue; seen.add(t);
  if (/\bNaN\b|\bundefined\b|\[object Object\]/.test(t)) out.push(t.slice(0, 160));
  else if (/^[a-z][a-zA-Z0-9]+(\.[a-zA-Z0-9_]+)+$/.test(t) && !/\.(com|org|io|net|log|bin|tlog|param|parm|plan|kml|kmz|json|lua|txt|apj|px4|ulg)$/.test(t)) out.push(t);
}
return out.slice(0, 20);"""


def js(code, *args):
    """Run async code with the app's own modules: S = lib/store, C = lib/core."""
    r = d.execute_async_script("""const done = arguments[arguments.length - 1];
(async () => { const S = await import('/src/lib/store.ts'); const C = await import('/src/lib/core.ts');
const A = Array.from(arguments).slice(0, -1); %s })().then(r => done({ok: r === undefined ? null : r}), e => done({err: String(e && e.stack || e)}));""" % code, *args)
    if "err" in r:
        raise RuntimeError(r["err"])
    return r["ok"]


def shot(n):
    try:
        d.save_screenshot(os.path.join(OUT, re.sub(r"[^\w.-]+", "_", n) + ".png"))
    except Exception:
        pass


def T():
    return js("const t = S.useApp.getState().t; return t && {armed: t.armed, mode: t.mode, alt: t.alt_rel, fix: t.gps_fix, wp: t.wp_current, home: t.dist_to_home, gs: t.groundspeed, lat: t.lat, lon: t.lon, has_home: t.has_home};")


def drain(where):
    for e in d.execute_script("const e = window.__mc ? window.__mc.errs : []; if (window.__mc) window.__mc.errs = []; return e;"):
        R["errors"].append(e)
    for t in d.execute_script(BAD_TEXT):
        R["errors"].append({"k": "text", "m": t, "at": where})


def step(name, ok, info=""):
    R["steps"].append({"step": name, "ok": bool(ok), "info": str(info)[:400]})
    print(("PASS " if ok else "FAIL ") + name, str(info)[:300], flush=True)
    if not ok:
        shot("FAIL-" + name)


def visit(label, code, wait=1.5):
    d.execute_script("window.__mc.where = arguments[0]", label)
    try:
        js(code)
    except Exception as e:
        R["errors"].append({"k": "driver", "m": str(e)[:800], "at": label})
    time.sleep(wait)
    crash = d.execute_script("const r = document.getElementById('root'); return r && r.innerText.length < 400 && r.querySelector('button.btn-primary') && /reload/i.test(r.innerText) ? r.innerText : null;")
    if crash:
        R["errors"].append({"k": "crash", "m": crash, "at": label})
        shot("CRASH-" + label)
        d.refresh(); time.sleep(5); d.execute_script(HOOK)
    drain(label)


def wait(pred, secs, every=1.0):
    t0 = time.time()
    while time.time() - t0 < secs:
        t = T()
        try:
            if t and pred(t):
                return t
        except Exception:
            pass
        for x in js("return S.useApp.getState().toasts.map(t => ({k: t.kind, m: t.text}));") or []:
            if x not in R["toasts"]:
                R["toasts"].append(x)
        time.sleep(every)
    return None


def click_text(text):
    return d.execute_script("""const els = [...document.querySelectorAll('button')].filter(b => b.offsetParent && !b.disabled);
const b = els.find(b => b.innerText.trim() === arguments[0]) || els.find(b => b.innerText.trim().startsWith(arguments[0]));
if (!b) return false; b.scrollIntoView({block: 'center'}); b.click(); return b.innerText.trim();""", text)


def press(label):
    """A two-tap confirm button: tap, then "Tap again to confirm"; then any confirm dialog."""
    c = click_text(label)
    time.sleep(0.5)
    click_text("Tap again to confirm")
    time.sleep(0.6)  # the confirm dialog ignores clicks in its first 250 ms
    dlg = d.execute_script("const dl = document.querySelector('[role=alertdialog]'); if (!dl) return null; const bs = dl.querySelectorAll('button'); bs[bs.length - 1].click(); return dl.innerText.slice(0, 120);")
    return c, dlg


def vehicle_drawer():
    js("S.useApp.getState().set({view: 'fly'}); S.useApp.getState().showDrawer('vehicle');")
    time.sleep(1.2)


def mode(name):
    vehicle_drawer()
    press(name)
    step(f"mode {name}", wait(lambda t: t["mode"].replace(" ", "").lower() == name.replace(" ", "").lower(), 15), T()["mode"])


def arm():
    KEY = "arguments[0].focus(); arguments[0].dispatchEvent(new KeyboardEvent('keydown', {key: arguments[1], bubbles: true}));"
    for _ in range(20):
        vehicle_drawer()
        s = [e for e in d.find_elements(By.CSS_SELECTOR, "[role=slider]") if e.is_displayed() and re.search("arm", e.get_attribute("aria-label") or "", re.I)]
        if s:
            for _ in range(5):
                d.execute_script(KEY, s[0], "ArrowRight"); time.sleep(0.2)
            d.execute_script(KEY, s[0], "Enter"); time.sleep(0.8)
            click_text("Arm anyway")  # open preflight checklist items ask first
        if wait(lambda t: t["armed"], 6):
            return step("arm (slide to arm)", True)
        time.sleep(5)  # SITL refuses to arm until the EKF has a position (30-60 s)
    step("arm (slide to arm)", False, js("return S.useApp.getState().messages.slice(-5).map(m => m.text);"))


def param_ui(name, value):
    """Params view: filter by name, type the value in its row and press Enter."""
    js("S.useApp.getState().set({view: 'params'});"); time.sleep(2)
    box = [e for e in d.find_elements(By.CSS_SELECTOR, "input[placeholder='Filter parameters']") if e.is_displayed()]
    if not box:
        return step(f"Params: write {name}", False, "no filter box")
    box[0].clear(); box[0].send_keys(name); time.sleep(1.5)
    cell = d.execute_script("""const r = [...document.querySelectorAll('tr[data-row]')].find(r => r.cells[1] && r.cells[1].innerText.trim() === arguments[0]);
return r ? r.querySelector('input.input') : null;""", name)
    if not cell:
        return step(f"Params: write {name}", False, "row not found")
    cell.send_keys(Keys.CONTROL, "a"); cell.send_keys(str(value)); cell.send_keys(Keys.ENTER)
    time.sleep(0.6)
    d.execute_script("const dl = document.querySelector('[role=alertdialog]'); if (dl) { const bs = dl.querySelectorAll('button'); bs[bs.length - 1].click(); }")
    t0 = time.time(); got = None
    while time.time() - t0 < 15:
        got = js("const p = S.useApp.getState().params[A[0]]; return p ? p.value : null;", name)
        if got is not None and abs(got - value) < 1e-3:
            break
        time.sleep(0.5)
    step(f"Params: write {name} = {value} through its row, the vehicle reports it back", got is not None and abs(got - value) < 1e-3, got)


def strip(id_, taps=1):
    """A button of the Fly view's flight controls gadget (a second tap confirms Pause)."""
    js("S.useApp.getState().set({view: 'fly'}); S.useApp.getState().closeUnpinnedDrawers();"); time.sleep(1)
    for _ in range(taps):
        ok = d.execute_script("const b = [...document.querySelectorAll('[data-strip=' + arguments[0] + ']')].find(b => b.offsetParent && !b.disabled); if (!b) return false; b.scrollIntoView({block: 'center'}); b.click(); return b.innerText.trim();", id_)
        if not ok:
            return None
        time.sleep(0.6)
    return ok


def confirm_preview():
    """The fleet command preview a flight control opens: slide (keys) or its Send button."""
    time.sleep(1)
    KEY = "arguments[0].focus(); arguments[0].dispatchEvent(new KeyboardEvent('keydown', {key: arguments[1], bubbles: true}));"
    s = [e for e in d.find_elements(By.CSS_SELECTOR, "[role=slider][aria-label^='Slide to']") if e.is_displayed()]
    if s:
        for _ in range(5):
            d.execute_script(KEY, s[-1], "ArrowRight"); time.sleep(0.2)
        d.execute_script(KEY, s[-1], "Enter")
        time.sleep(1)
        return "slide"
    return d.execute_script("""const b = [...document.querySelectorAll('[role=dialog] button.btn-primary, .modal button.btn-primary')].filter(b => b.offsetParent && !b.disabled).pop();
if (!b) return null; b.click(); return b.innerText.trim();""")


def change_alt(alt):
    """Flight controls > Altitude: type the height and press Go to."""
    if not strip("alt"):
        return step(f"Altitude to {alt} m", False, "no Altitude button")
    box = [e for e in d.find_elements(By.CSS_SELECTOR, "input[aria-label^='Target altitude above home']") if e.is_displayed()]
    if not box:
        return step(f"Altitude to {alt} m", False, "no altitude box")
    box[0].send_keys(Keys.CONTROL, "a"); box[0].send_keys(str(alt)); time.sleep(0.4)
    click_text("Go to")
    how = confirm_preview()
    step(f"Flight controls: Altitude to {alt} m climbs there", wait(lambda t: abs(t["alt"] - alt) < 1.0, 40), (how, T()))


def offset(lat, lon, n, e):
    return lat + n / 111320.0, lon + e / (111320.0 * math.cos(math.radians(lat)))


def mission(legs, alt):
    t = T()
    item = lambda cmd, frame, x, y, z: {"seq": 0, "frame": frame, "command": cmd, "param1": 0, "param2": 0, "param3": 0, "param4": 0, "x": x, "y": y, "z": z, "autocontinue": True}
    items = [item(16, 0, t["lat"], t["lon"], 0)] + [item(16, 3, *offset(t["lat"], t["lon"], n, e), alt) for n, e in legs] + [item(20, 2, 0, 0, 0)]
    for i, it in enumerate(items):
        it["seq"] = i
    # What clicking the map in the Plan view builds, then the UI's own Write and Read.
    js("S.useApp.getState().set({view: 'plan', mission: A[0], missionDirty: true});", items); time.sleep(2)
    click_text("Write"); time.sleep(4)
    step("Plan: Write mission", not js("return S.useApp.getState().missionDirty;"), R["toasts"][-2:])
    js("S.useApp.getState().set({mission: []});"); time.sleep(0.5)
    click_text("Read"); time.sleep(4)
    got = js("return S.useApp.getState().mission.map(m => [m.command, m.x, m.y, m.z]);")
    ok = len(got) == len(items) and all(g[0] == w["command"] and abs(g[1] - w["x"]) < 1e-5 and abs(g[2] - w["y"]) < 1e-5 and abs(g[3] - w["z"]) < 0.01 for g, w in zip(got[1:], items[1:]))
    step("Plan: Read mission back", ok, got)


try:
    time.sleep(8)
    d.execute_script(HOOK)
    for b in d.find_elements(By.XPATH, "//button[normalize-space()='Got it']"):
        b.click()
    if not js("return S.useApp.getState().vehicleSeen;"):
        js("await C.core.connect(A[0]);", a.url)
    t0 = time.time()
    while time.time() - t0 < 240 and not js("const s = S.useApp.getState(); return s.vehicleSeen && Object.keys(s.params).length > 200 && !s.paramProgress && !!s.profile;"):
        time.sleep(2)
    st = js("const s = S.useApp.getState(); return {seen: s.vehicleSeen, params: Object.keys(s.params).length, kind: s.profile && s.profile.kind};")
    step("connect and load parameters", st["seen"] and st["params"] > 200, st)
    drain("connect")

    for v in ["fly", "plan", "setup", "params", "tools"]:
        visit(f"view {v}", f"S.useApp.getState().set({{view: '{v}'}});", 2.5)
    for p in js("const m = await import('/src/views/SetupView.tsx'); return Array.from(m.SETUP_PAGES);"):
        visit(f"setup {p}", f"S.useApp.getState().set({{view: 'setup', setupPage: '{p}'}});", 2)
    for p in js("const m = await import('/src/lib/tools.ts'); return Array.from(m.TOOLS_PAGES);"):
        visit(f"tools {p}", f"S.useApp.getState().set({{view: 'tools'}}); (await import('/src/lib/tools.ts')).useTools.getState().set({{page: '{p}'}});", 2.5)
    for dr in ["link", "vehicle", "outputs", "preflight", "safety", "alerts", "video", "map", "status", "logs", "app", "help"]:
        visit(f"drawer {dr}", f"S.useApp.getState().set({{view: 'fly'}}); S.useApp.getState().showDrawer('{dr}');", 2)
        js("S.useApp.getState().closeUnpinnedDrawers();")
    step("every view, page and drawer renders without errors", not R["errors"], R["errors"][:5])

    if a.fly and a.kind == "copter":
        rtl_alt = js("const p = S.useApp.getState().params.RTL_ALT; return p ? p.value : null;")
        param_ui("RTL_ALT", 2500)
        param_ui("RTL_ALT", rtl_alt)
        wait(lambda t: t["fix"] >= 3 and t["has_home"], 120, 2)
        mode("Guided")
        arm()
        vehicle_drawer(); press("Takeoff")
        step("Takeoff climbs to 8 m", wait(lambda t: t["alt"] > 8, 60), T())
        change_alt(15)
        mission([(60, 0), (60, 60), (0, 60)], 20)
        vehicle_drawer(); press("Start mission")
        step("Start mission flies to waypoint 2", wait(lambda t: t["wp"] >= 2 and t["gs"] > 2, 90), T())
        how = strip("pause", 2), confirm_preview()
        step("Flight controls: Pause stops the copter", wait(lambda t: t["gs"] < 0.5, 20), (how, T()))
        wp = T()["wp"]
        time.sleep(3)
        step("it stays stopped while paused", T()["gs"] < 0.5 and T()["wp"] == wp, T())
        # Paused, the same button says Continue (one tap, then its preview).
        how = strip("continue"), confirm_preview()
        step("Flight controls: Continue flies the mission on", wait(lambda t: t["mode"] == "AUTO" and t["gs"] > 2, 20), (how, T()))
        step("Start mission flies to waypoint 3", wait(lambda t: t["wp"] >= 3, 120), T())
        vehicle_drawer(); press("RTL")
        step("Return lands and disarms near home", wait(lambda t: not t["armed"] and t["home"] < 10, 240, 2), T())
        js("S.useApp.getState().set({view: 'tools'}); (await import('/src/lib/tools.ts')).useTools.getState().set({page: 'logs'}); (await import('/src/lib/logLibrary.ts')).useLibraryPrefs.getState().set({filter: 'vehicle'});")
        time.sleep(8)
        n = d.execute_script("return document.querySelectorAll('table tbody tr').length;")
        step("Tools > Logs > On the vehicle lists the flight's log", n > 0, f"rows={n}")
        js("(await import('/src/lib/logLibrary.ts')).useLibraryPrefs.getState().set({filter: 'all'});")
        time.sleep(4)
        n = d.execute_script("return document.querySelectorAll('table tbody tr').length;")
        step("Tools > Logs lists the recorded telemetry log", n > 1, f"rows={n}")
        drain("flight")
        step("no UI errors while flying", not R["errors"], R["errors"][:5])

        # Replay must never lose the live links: open the flight's telemetry
        # log with a second link open, close the replay, and both come back.
        extra = "udpin:0.0.0.0:14599"
        js("await C.core.addLink(A[0], true); await (await import('/src/lib/fleet.ts')).refreshLinks();", extra)
        before = js("return (await import('/src/lib/savedFleets.ts')).useSavedFleets.getState().lastOpen;")
        step("a second link is open before the replay", extra in before and len(before) >= 2, before)
        tlog = js("const L = await import('/src/lib/logLibrary.ts'); const f = (await L.libraryApi.list()).filter(f => f.kind === 'tlog').sort((x, y) => y.size - x.size)[0]; return f && f.path;")
        js("await (await import('/src/lib/logs.ts')).openReplay(A[0]);", tlog)
        time.sleep(4)
        st = js("const L = await import('/src/lib/logs.ts'); const F = await import('/src/lib/savedFleets.ts'); return {replay: !!L.useLogs.getState().replay, lastOpen: F.useSavedFleets.getState().lastOpen, kept: F.useSavedFleets.getState().beforeReplay};")
        step("replay opens and keeps the live links for later", st["replay"] and st["lastOpen"] == before and st["kept"] == before, st)
        js("await (await import('/src/lib/logs.ts')).closeReplay();")
        t0 = time.time()
        back = None
        while time.time() - t0 < 60:
            back = js("const i = await C.core.linkInfo(); return {links: i.links, connected: i.connected, seen: S.useApp.getState().vehicleSeen, fleet: (await import('/src/lib/fleet.ts')).useFleet.getState().links};")
            if back["connected"] and sorted(back["links"]) == sorted(before) and back["seen"]:
                break
            time.sleep(2)
        step("closing the replay reopens every live link and the vehicle comes back", back and back["connected"] and sorted(back["links"]) == sorted(before) and back["seen"], back)
        after = js("return (await import('/src/lib/savedFleets.ts')).useSavedFleets.getState().lastOpen;")
        step("the links from last time survive the replay", sorted(after) == sorted(before), after)
        drain("replay")
        step("no UI errors around the replay", not R["errors"], R["errors"][:5])
finally:
    try:
        R["messages"] = js("return S.useApp.getState().messages.slice(-20).map(m => m.text);")
    except Exception:
        pass
    json.dump(R, open(os.path.join(OUT, "report.json"), "w"), indent=1)
    d.quit()

failed = [s["step"] for s in R["steps"] if not s["ok"]]
for e in R["errors"]:
    print("UI ERROR", e.get("at"), e.get("k"), e.get("m", "")[:300])
print("FAILED:" if failed else "ok", failed or "")
sys.exit(1 if failed else 0)
