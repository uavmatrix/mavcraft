// Android emulator smoke test (android.yml): drives the app's WebView over
// the Chrome DevTools protocol (adb forward to webview_devtools_remote).
//   1. the Fly view loads, video first (phone layout A)
//   2. connects to ArduCopter SITL on the host (tcp:10.0.2.2:5760) and hears it
//   3. view only: the core refuses arm, mode and parameter writes
//   4. plays an RTP/H.264 test stream (udp:5600) and measures the WebView
//      decoder latency (decode() to output) per frame
// Screenshots and a summary go to OUT.
// Usage: node android_smoke.mjs <cdp-url> <out-dir>
import { chromium } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";

const [cdp = "http://127.0.0.1:9222", out = "android-smoke"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const summary = { ok: true, steps: [] };
const step = (name, ok, detail) => {
  summary.steps.push({ name, ok, detail });
  if (!ok) summary.ok = false;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + JSON.stringify(detail) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.connectOverCDP(cdp);
const ctx = browser.contexts()[0];
let page = ctx.pages()[0];
for (let i = 0; !page && i < 30; i++) {
  await sleep(1000);
  page = ctx.pages()[0];
}
if (!page) throw new Error("no WebView page");
const invoke = (cmd, args) =>
  page.evaluate(
    ([c, a]) =>
      window.__TAURI_INTERNALS__.invoke(c, a).then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      ),
    [cmd, args ?? {}],
  );
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });

await page.waitForSelector("[data-fly-view]", { timeout: 60000 });
const mobile = await page.evaluate(() => document.documentElement.hasAttribute("data-mobile"));
step("fly view loads, marked mobile", mobile);
await shot("1-start");

// Connect to SITL on the host.
const conn = await invoke("connect", { url: "tcp:10.0.2.2:5760", adopt: true });
step("connect tcp:10.0.2.2:5760", conn.ok, conn.ok ? undefined : conn.e);
let heard = false;
for (let i = 0; i < 60 && !heard; i++) {
  await sleep(1000);
  heard = await page.evaluate(() => /STABILIZE|LOITER|GUIDED|ALT_HOLD/.test(document.body.innerText));
}
step("vehicle heard (mode shown in top bar)", heard);
await shot("2-connected");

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
    // The emulator's codecs vary; reported, not required.
    console.log("WARN video: no decoded frames in the emulator", JSON.stringify(dec));
  }
}

writeFileSync(`${out}/summary.json`, JSON.stringify(summary, null, 2));
await browser.close().catch(() => {});
process.exit(summary.ok ? 0 : 1);
