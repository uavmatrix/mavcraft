// Android emulator smoke test (android.yml): drives the app's WebView over
// the Chrome DevTools protocol (adb forward to webview_devtools_remote).
//   0. a uavcast-link opened the app (android_emulator.sh starts it with one), and
//      another one while it runs: each fills its Connect ID in, and nothing connects
//   1. the Fly view loads, video first (phone layout A)
//   2. connects to ArduCopter SITL on the host (tcp:10.0.2.2:5760) and hears it
//   3. your position from the device's own location: Android asks for it, then a fix comes
//   4. the on-screen sticks take control of the vehicle
//   5. view only: the core refuses arm, mode and parameter writes
//   6. plays an RTP/H.264 test stream (udp:5600) and measures the WebView
//      decoder latency (decode() to output) per frame
// Screenshots and a summary go to OUT.
// Usage: node android_smoke.mjs <cdp-url> <out-dir> [package]
// Plain CDP over the WebView's DevTools socket (Node's WebSocket): an Android
// WebView has no browser-level target, so Playwright's connectOverCDP can't attach.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const [cdp = "http://127.0.0.1:9222", out = "android-smoke", pkg = "com.uavmatrix.oxide"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const summary = { ok: true, steps: [] };
const step = (name, ok, detail) => {
  summary.steps.push({ name, ok, detail });
  if (!ok) summary.ok = false;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + JSON.stringify(detail) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target = null;
for (let i = 0; i < 30 && !target; i++) {
  const list = await fetch(`${cdp}/json`).then((r) => r.json()).catch(() => []);
  target = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!target) await sleep(1000);
}
if (!target) throw new Error("no WebView page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
let nextId = 1;
const waiting = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && waiting.has(m.id)) {
    const { res, rej } = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
  }
};
/** One CDP call; gives up after `ms` so a lost answer (page reloaded, WebView busy) can't hang the run. */
const send = (method, params = {}, ms = 20000) =>
  new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      rej(new Error(`CDP ${method} timed out after ${ms} ms`));
    }, ms);
    waiting.set(id, {
      res: (v) => (clearTimeout(timer), res(v)),
      rej: (e) => (clearTimeout(timer), rej(e)),
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
ws.onclose = () => console.log("CDP socket closed");
await send("Page.enable");
await send("Runtime.enable");
/** Evaluate `fn(arg)` in the page and return its (awaited) JSON value. */
const evaluate = async (fn, arg) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(${JSON.stringify(arg ?? null)})`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const page = {
  evaluate,
  waitForSelector: async (sel, { timeout = 30000 } = {}) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await evaluate((s) => !!document.querySelector(s), sel).catch(() => false)) return;
      await sleep(500);
    }
    throw new Error(`timeout waiting for ${sel}`);
  },
  reload: async () => {
    await send("Page.reload");
    await sleep(4000);
  },
  addInitScript: (fn) => send("Page.addScriptToEvaluateOnNewDocument", { source: `(${fn})()` }),
  screenshot: async ({ path }) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(path, Buffer.from(r.data, "base64"));
  },
};
const invoke = (cmd, args) =>
  evaluate(
    ([c, a]) =>
      window.__TAURI_INTERNALS__.invoke(c, a).then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      ),
    [cmd, args ?? {}],
  ).catch((e) => ({ ok: false, e: { code: "cdp", detail: e.message } }));
const shot = (name) => {
  console.log(`screenshot ${name}`);
  return page.screenshot({ path: `${out}/${name}.png` }).catch((e) => console.log("screenshot failed", e.message));
};

// The first start has no vehicle: the start screen stands in for the Fly view.
await page.waitForSelector("[data-testid=start-screen], [data-fly-view]", { timeout: 60000 });
const mobile = await page.evaluate(() => document.documentElement.hasAttribute("data-mobile"));
step("the app loads, marked mobile", mobile);
await shot("1-start");

// Links from a web page or a QR code (uavcast-link:<Connect ID>).
const filledIn = async (id) => {
  for (let i = 0; i < 20; i++) {
    if (await page.evaluate((v) => [...document.querySelectorAll("input")].some((x) => x.value === v && x.getClientRects().length > 0), id).catch(() => false)) return true;
    await sleep(500);
  }
  return false;
};
step("the link that started the app is filled in", await filledIn("a1".repeat(32)));
await shot("1-link-start");
execFileSync("adb", ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", `uavcast-link:${"b2".repeat(32)}`, pkg]);
step("a link opened while the app runs is filled in", await filledIn("b2".repeat(32)));
await shot("1-link-running");
const linked = await invoke("link_info");
step("a link alone connects to nothing", linked.ok && !linked.v?.links?.some((l) => l.startsWith("uavlink:")), linked.ok ? { links: linked.v?.links } : linked.e);

// Connect to SITL on the host.
const conn = await invoke("connect", { url: "tcp:10.0.2.2:5760", adopt: true });
step("connect tcp:10.0.2.2:5760", conn.ok, conn.ok ? undefined : conn.e);
let heard = false;
for (let i = 0; i < 60 && !heard; i++) {
  await sleep(1000);
  heard = await page
    .evaluate(() => /STABILIZE|LOITER|GUIDED|ALT_HOLD|Stabilize|Loiter|Guided/.test(document.body.innerText))
    .catch((e) => (console.log("check failed:", e.message), false));
}
step("vehicle heard (mode shown in top bar)", heard);
await page.waitForSelector("[data-fly-view]", { timeout: 30000 }).then(
  () => step("fly view opens with the vehicle", true),
  () => step("fly view opens with the vehicle", false),
);
await shot("2-connected");

// Your position: Connections > Your position > "This device's location".
const adb = (...a) => execFileSync("adb", a, { encoding: "utf8", maxBuffer: 64 << 20 });
const screen = (name) => writeFileSync(`${out}/${name}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 << 20 }));
/** Picks where your position comes from, as a finger would. */
const pickSource = (value) =>
  page.evaluate(async (v) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // The alpha notice of the first vehicle.
    [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Got it")?.click();
    if (!document.querySelector("[data-your-position]")) {
      if (!document.querySelector("aside")) document.querySelector('[title="Connections"]').click();
      await wait(800);
      [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Your position"))?.click();
      await wait(500);
    }
    const sel = document.querySelector("[data-your-position] select");
    sel.scrollIntoView({ block: "center" });
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, v);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
const position = () => page.evaluate(() => document.querySelector("[data-your-position]")?.innerText ?? "").catch(() => "");
try {
  await pickSource("device");
  let asked = false;
  for (let i = 0; i < 10 && !asked; i++) {
    await sleep(1000);
    asked = adb("shell", "dumpsys", "activity", "activities").includes("GrantPermissionsActivity");
  }
  await sleep(1500);
  screen("2b-location-asked");
  step("Android asks for the location", asked, asked ? undefined : { shown: (await position()).split("\n") });
  // The dialog can't be pressed from here while the map redraws: allow it, then pick the source again.
  for (const p of ["COARSE", "FINE"]) {
    try {
      adb("shell", "pm", "grant", pkg, `android.permission.ACCESS_${p}_LOCATION`);
    } catch (e) {
      console.log(`grant ${p}: ${String(e.stderr ?? e.message).trim().split("\n")[0]}`);
    }
  }
  if (asked) adb("shell", "input", "keyevent", "KEYCODE_BACK");
  await sleep(1500);
  await pickSource("off");
  await sleep(500);
  await pickSource("device");
  let fix = false;
  for (let i = 0; i < 20 && !fix; i++) {
    adb("emu", "geo", "fix", "10.7461", String(59.9127 + i * 1e-5), "20");
    await sleep(1500);
    fix = /59\.91\d+, 10\.74\d+/.test(await position());
  }
  screen("2c-location");
  step("your position comes from the device", fix, fix ? undefined : { shown: (await position()).split("\n") });
  await pickSource("off");
} catch (e) {
  step("your position comes from the device", false, { error: e.message });
}

// The on-screen sticks: the only ones here, as gilrs has no Android support.
const setSticks = (on) =>
  page.evaluate((v) => {
    const k = "mavcraft.settings";
    const s = JSON.parse(localStorage.getItem(k) || "{}");
    localStorage.setItem(k, JSON.stringify({ ...s, virtualSticks: v }));
  }, on);
const press = (label) =>
  page.evaluate((l) => {
    const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === l);
    b?.click();
    return !!b;
  }, label);
await setSticks(true);
await page.reload();
// The emulator can be too slow to keep feeding them (twice a second at least): then the press is
// refused, or they had control and rightly let go. So press again, as a user would.
let took = false;
let hadControl = false;
let sticks;
for (let i = 0; i < 25 && !hadControl; i++) {
  await sleep(1000);
  took = (await press("Take control").catch(() => false)) || took;
  if (!took) continue;
  await sleep(500);
  sticks = await invoke("joy_status");
  hadControl = sticks.v?.enabled === true || sticks.v?.stopped === "device_lost";
}
await shot("2d-sticks");
step("the on-screen sticks take control", hadControl, { pressed: took, status: sticks?.ok ? sticks.v : sticks?.e });
await press("Release").catch(() => false);
await setSticks(false);

// View only: the core refuses what changes the vehicle.
await invoke("set_view_only", { on: true });
const arm = await invoke("arm", { arm: true, force: false });
const mode = await invoke("set_mode", { mode: "GUIDED" });
const param = await invoke("set_param", { name: "WPNAV_SPEED", value: 777 });
const code = (r) => (r.ok ? "sent" : (r.e?.code ?? JSON.stringify(r.e)));
step("view only refuses arm, mode, param", [arm, mode, param].every((r) => !r.ok && r.e?.code === "view_only"), {
  arm: code(arm),
  mode: code(mode),
  param: code(param),
});
await page.evaluate(() => {
  const k = "mavcraft.settings";
  const s = JSON.parse(localStorage.getItem(k) || "{}");
  localStorage.setItem(k, JSON.stringify({ ...s, viewOnly: true }));
});
await page.reload();
await page.waitForSelector("[data-view-only-badge]", { timeout: 30000 }).then(
  () => step("view only badge shown", true),
  () => step("view only badge shown", false),
);
await sleep(3000);
await shot("3-view-only");
await page.evaluate(() => {
  const k = "mavcraft.settings";
  const s = JSON.parse(localStorage.getItem(k) || "{}");
  localStorage.setItem(k, JSON.stringify({ ...s, viewOnly: false }));
});
await invoke("set_view_only", { on: false });

// Video: decoder latency inside the WebView. Wrap VideoDecoder before the
// app makes one, then turn on the test stream.
if (process.env.VIDEO !== "0") {
  await page.addInitScript(() => {
    const Real = window.VideoDecoder;
    if (!Real) return;
    window.__dec = { lat: [], frames: 0, hw: null };
    window.VideoDecoder = class extends Real {
      constructor(init) {
        const sent = new Map();
        super({
          ...init,
          output: (f) => {
            const t0 = sent.get(f.timestamp);
            if (t0 !== undefined) window.__dec.lat.push(performance.now() - t0), sent.delete(f.timestamp);
            window.__dec.frames++;
            init.output(f);
          },
        });
        this.__sent = sent;
      }
      configure(c) {
        window.__dec.hw = c.hardwareAcceleration ?? "no-preference";
        return super.configure(c);
      }
      decode(chunk) {
        this.__sent.set(chunk.timestamp, performance.now());
        return super.decode(chunk);
      }
    };
  });
  await page.evaluate(() => {
    const k = "mavcraft.settings";
    const s = JSON.parse(localStorage.getItem(k) || "{}");
    localStorage.setItem(k, JSON.stringify({ ...s, videoUrl: "udp://0.0.0.0:5600", videoAutoStart: true, mainView: "video" }));
  });
  await page.reload();
  await sleep(20000);
  const dec = await page.evaluate(() => window.__dec ?? null);
  await shot("4-video");
  if (dec && dec.lat.length) {
    const l = [...dec.lat].sort((a, b) => a - b);
    const pct = (p) => Math.round(l[Math.min(l.length - 1, Math.floor((p / 100) * l.length))]);
    summary.video = { frames: dec.frames, decoderLatencyMs: { p50: pct(50), p90: pct(90), max: Math.round(l.at(-1)) }, hardware: dec.hw };
    step("video plays", dec.frames > 30, summary.video);
  } else {
    summary.video = { frames: dec?.frames ?? 0 };
    step("video plays", false, { decoder: dec });
  }
}

writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));
ws.close();
process.exit(summary.ok ? 0 : 1);
