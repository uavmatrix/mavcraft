// Drives the simulator test build (ios.yml) on an iPhone or an iPad:
//   node app/e2e/ios_smoke.mjs <MavCraft.app> <vehicle simulator> <out dir> <device> <iOS>
// It runs in the background (ios_drive.sh) and writes a line for each CHECKS
// below to <out dir>/marks as it goes. ios.yml has a step for each, which waits
// for its line (ios_wait.sh): so GitHub's page shows how far a run is and what
// failed, even when the Mac freezes and takes its log with it.
// A simulator shares the Mac's network, so vehicle and video send to 127.0.0.1.
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { loadavg } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [app, vehicle, out, DEVICE, IOS] = process.argv.slice(2);
const ID = "com.uavmatrix.mavcraft";
mkdirSync(out, { recursive: true });
/** Runs a tool, and gives up on it after `ms`: simctl can hang for good on a busy Mac. */
const run = (cmd, args, ms = 60000) =>
  new Promise((done, fail) => {
    const t = Date.now();
    execFile(cmd, args, { encoding: "utf8", timeout: ms, killSignal: "SIGKILL" }, (e, stdout, stderr) => {
      const what = `${cmd} ${args.slice(0, 3).join(" ")}`;
      const took = Date.now() - t;
      if (took > 5000) console.log(`  ${what}: ${Math.round(took / 1000)} s`);
      if (e) fail(new Error(e.killed ? `${what} hung for ${ms / 1000} s` : `${what}: ${stderr || e.message}`));
      else done(stdout);
    });
  });
const sim = (...a) => run("xcrun", ["simctl", ...a]);
/**
 * The simulator called `name`, or `name (its chip)`, on the newest iOS `IOS`: the
 * Mac has one of each name per iOS version, and a new chip changes an iPad's name.
 */
async function find(name) {
  const { devices } = JSON.parse(await run("xcrun", ["simctl", "list", "devices", "available", "--json"], 120000));
  const version = (os) => os.match(/iOS-(\d+)-(\d+)/)?.slice(1).map(Number) ?? [0, 0];
  const all = Object.entries(devices)
    .flatMap(([os, list]) => list.filter((d) => d.name === name || d.name.startsWith(`${name} (`)).map((d) => ({ udid: d.udid, v: version(os) })))
    .filter((d) => d.v[0] === Number(IOS))
    .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1]);
  if (!all.length) throw new Error("no such simulator on this Mac");
  console.log(`${name}: iOS ${all[0].v.join(".")}, ${all[0].udid}`);
  return all[0].udid;
}
/** Starts the simulator and waits until it is up. The first start on a new Mac takes minutes. */
async function boot(name) {
  for (let i = 0; ; i++) {
    try {
      return await run("xcrun", ["simctl", "bootstatus", name, "-b"], 240000);
    } catch (e) {
      if (i === 1) throw e;
      console.log(`${name}: ${e.message}, starting it again`);
      await sim("shutdown", name).catch(() => {});
    }
  }
}
/**
 * iOS 27 draws all its wallpapers and widgets and sets up its own apps after the
 * first start, for longer than the test takes, and next to that nothing installs
 * or opens. A simulator's processes are the Mac's own: hold those of iOS that no
 * app needs.
 */
const IDLE = new RegExp(
  `/(${[
    "chronod|Spotlight|NewsToday\\d*|RhizomePoster|[^/]*(Widget|Poster)[^/]*Extension|WidgetRenderer[^/]*",
    "ScreenTimeAgent|STExtractionService|Family|MobileCal|calaccessd|maild|healthd|healthappd|homed",
    "intelligence\\w+|siriactionsd|BackgroundShortcutRunner|amsengagementd|mobileassetd|apsd|CMFSyncAgent|clipserviced",
  ].join("|")})$`,
);
async function settle(ms) {
  const t = Date.now();
  const held = new Set();
  await sleep(15000);
  do {
    for (const line of (await run("ps", ["-Ao", "pid=,comm="])).split("\n")) {
      const [, pid, path] = line.match(/^\s*(\d+) (.*)$/) ?? [];
      if (!pid || held.has(pid) || !/simruntime|CoreSimulator/i.test(path) || !IDLE.test(path)) continue;
      held.add(pid);
      try {
        process.kill(Number(pid), "SIGSTOP");
      } catch {} // Gone by itself.
    }
    await sleep(5000);
  } while (loadavg()[0] > 15 && Date.now() - t < ms);
  console.log(`  held ${held.size} of iOS's own; load ${loadavg()[0].toFixed(0)} after ${Math.round((Date.now() - t) / 1000)} s`);
}
/** Turns the simulator on its side, like the app is used. Before Xcode 27 only its window's menu can. */
async function turn(id) {
  const turned = await run("xcrun", ["devicectl", "device", "orientation", "set", "--device", id, "landscapeLeft"], 120000).catch((e) => e);
  if (!(turned instanceof Error)) return;
  console.log(`  devicectl can't turn it: ${turned.message.slice(0, 300)}`);
  await run("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", id]);
  await sleep(8000);
  const click = 'tell application "System Events" to tell process "Simulator" to click menu item "Rotate Left" of menu "Device" of menu bar 1';
  await run("osascript", ["-e", 'tell application "Simulator" to activate', "-e", "delay 1", "-e", click]);
  await sleep(3000);
}
/** The picture as text in the log: the only way to it without signing in to GitHub. */
async function toLog(png) {
  const jpg = png.replace(/png$/, "jpg");
  await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "60", "-Z", "1000", png, "--out", jpg]);
  const lines = readFileSync(jpg).toString("base64").match(/.{1,4000}/g);
  const n = jpg.split("/").pop();
  console.log(`::group::${n}\n${lines.map((l) => `@@${n} ${l}`).join("\n")}\n::endgroup::`);
}

// The page (ios_page.js) asks for work and posts the answer.
let job = null;
let seen = 0;
let ids = 0;
createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/next") {
    seen = Date.now();
    res.end(JSON.stringify(job ? { id: job.id, js: job.js } : {}));
    return;
  }
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    res.end();
    const a = JSON.parse(body);
    if (req.url === "/log") return console.log("  ", a);
    if (job?.id !== a.id) return;
    const { done, fail } = job;
    job = null;
    if (a.error) fail(new Error(a.error));
    else done(a.value);
  });
}).listen(8124);

const page = (js, ms = 30000) =>
  new Promise((done, fail) => {
    const id = ++ids;
    job = { id, js, done, fail };
    setTimeout(() => {
      if (job?.id !== id) return;
      job = null;
      fail(new Error(`no answer from the page: ${js.slice(0, 80)}`));
    }, ms);
  });

async function until(what, ms, ok) {
  const t = Date.now();
  let last;
  while (Date.now() - t < ms) {
    last = await Promise.resolve(ok()).catch((e) => e);
    if (last && !(last instanceof Error)) return last;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`);
}

const VEHICLE_ON = `return !document.querySelector("[data-testid=start-screen]") && !!document.querySelector("nav")`;
/** Something was heard from the vehicle in the last 1.5 s. */
const TELEMETRY_FRESH = `return (await window.__TAURI_INTERNALS__.invoke("fleet_list")).some((v) => v.age_ms < 1500)`;
/** A number that changes with the picture of the largest canvas that shows a 1280x720 frame, or 0. */
const PICTURE = `
  const v = [...document.querySelectorAll("canvas")].find((c) => c.width === 1280 && c.height === 720);
  if (!v) return 0;
  const c = document.createElement("canvas"); c.width = 64; c.height = 36;
  const g = c.getContext("2d"); g.drawImage(v, 0, 0, 64, 36);
  return g.getImageData(0, 0, 64, 36).data.reduce((h, x) => (h * 31 + x) | 0, 7);`;

const invoke = (cmd, args = {}) => page(`return window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`, 30000);
/** Map pictures that arrived and are on the screen. */
const TILES = `return [...document.querySelectorAll("img.leaflet-tile-loaded")].filter((i) => i.naturalWidth > 1 && i.getBoundingClientRect().width).length`;
const mapShows = () => until("the map pictures", 60000, async () => (await page(TILES)) >= 4);

async function videoMoves(ms) {
  const first = await until("a video picture", ms, () => page(PICTURE));
  return until("the video to move", 10000, async () => {
    const now = await page(PICTURE);
    return now !== 0 && now !== first;
  });
}

/** What the steps of ios.yml wait for: a line "<ok|failed> <check>: <why>" each. */
const CHECKS = ["simulator", "page", "edges", "vehicle", "video", "resume", "takeoff", "demo", "map", "plan", "camera"];
const marked = new Set();
function mark(check, failed) {
  marked.add(check);
  const why = failed ? `: ${String(failed.message ?? failed).replaceAll("\n", " ").slice(0, 600)}` : "";
  console.log(`${DEVICE}: ${check} ${failed ? "FAILED" : "ok"}${why}`);
  appendFileSync(join(out, "marks"), `${failed ? "failed" : "ok"} ${check}${why}\n`);
}
/** Runs one check. A failure doesn't stop the rest: a free Mac is rare, so one run should tell as much as it can. */
async function check(what, run) {
  try {
    await run();
    mark(what);
    return true;
  } catch (e) {
    mark(what, e);
    await shot(`failed-${what}`);
    return false;
  }
}

let id = "";
/** A picture for whoever reads the log. On a busy Mac it can fail, which says nothing about the app. */
const shot = (what) => picture(what).catch((e) => console.log(`no picture of ${what}: ${e.message}`));
async function picture(what) {
  const png = join(out, `${DEVICE.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}-${what}.png`);
  await run("xcrun", ["simctl", "io", id, "screenshot", png], 30000);
  await toLog(png);
}
async function launch(part) {
  seen = 0;
  const said = await sim("launch", "--terminate-running-process", `--stdout=${join(out, part)}.log`, `--stderr=${join(out, part)}.err`, id, ID);
  await until("the page", 90000, () => seen > 0);
  return Number(said.split(":").pop());
}

/** What the page and iOS say about the screen. */
const FACTS = `
  const strips = (of) => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;padding:" + ["top", "right", "bottom", "left"].map(of).join(" ");
    document.body.append(probe);
    const p = getComputedStyle(probe);
    const px = [p.paddingTop, p.paddingRight, p.paddingBottom, p.paddingLeft].map(parseFloat);
    probe.remove();
    return px;
  };
  const safe = strips((s) => "var(--safe-" + s + ")");
  const env = strips((s) => "env(safe-area-inset-" + s + ")"); // For the log: what the web view thinks.
  const native = await window.__TAURI_INTERNALS__.invoke("safe_area").catch(String); // And what iOS says.
  const r = document.getElementById("root").getBoundingClientRect();
  const avc = "VideoDecoder" in window && (await VideoDecoder.isConfigSupported({ codec: "avc1.42e01f" })).supported;
  const d = document.documentElement.dataset;
  return { ua: navigator.userAgent, page: [innerWidth, innerHeight], screen: [screen.width, screen.height].sort((a, b) => b - a), safe, env, native, root: [r.top, innerWidth - r.right, innerHeight - r.bottom, r.left], ios: "ios" in d, phone: "phone" in d, avc, webgl2: !!document.createElement("canvas").getContext("webgl2") };`;

async function main() {
  const iphone = DEVICE.startsWith("iPhone");
  const up = await check("simulator", async () => {
    id = await find(DEVICE);
    await boot(id);
    // Passes on every line iOS logs, which nobody reads here.
    await sim("spawn", id, "launchctl", "bootout", "system/com.apple.diagnosticd").catch((e) => console.log(`  diagnosticd stays: ${e.message}`));
    await settle(720000);
    // An iPad stays upright otherwise, with the app small in the middle; an iPhone turns the app itself.
    if (!iphone) await turn(id).catch((e) => console.log(`::warning::${DEVICE}: still upright: ${e.message}`));
    const install = () => run("xcrun", ["simctl", "install", id, app], 180000);
    await install().catch(async (e) => {
      console.log(`${e.message}, trying again`);
      await settle(120000);
      await install();
    });
    await run("xcrun", ["simctl", "privacy", id, "grant", "location", ID], 180000);
  });
  if (!up) return;
  let pid = 0;
  const opened = await check("page", async () => {
    pid = await launch("link");
    await until("the start screen", 30000, () => page(`return !!document.querySelector("[data-testid=start-connect]")`));
    if (await page(`return /\\b(alpha|beta)\\b/i.test(document.body.innerText)`)) throw new Error("the App Store takes no app that calls itself alpha or beta");
    await shot("start");
  });
  if (!opened) return;
  await check("edges", async () => {
    await sleep(4000); // Until iOS has turned the screen.
    const facts = await until("the page's sizes", 60000, () => page(FACTS));
    console.log(JSON.stringify({ DEVICE, ...facts }));
    const problems = [];
    if (!facts.ios) problems.push("not recognised as an iPhone or iPad");
    if (facts.phone !== iphone) problems.push("phone and tablet mixed up");
    if (facts.page[0] < facts.page[1]) problems.push("not in landscape");
    if (facts.page.some((x, i) => x !== facts.screen[i])) problems.push("the page doesn't fill the screen");
    if (facts.root.some((x, i) => Math.abs(x - facts.safe[i]) > 1)) problems.push("the app doesn't fill the safe area");
    if (iphone && !(facts.safe[1] && facts.safe[3])) problems.push("no safe area at the camera cutout");
    if (!facts.avc) problems.push("no H.264 decoder");
    if (problems.length) throw new Error(`${problems.join("; ")} ${JSON.stringify(facts)}`);
  });
  const kids = [];
  try {
    await link(pid, kids);
  } finally {
    for (const k of kids) k.kill();
  }
  await demo();
}

/**
 * The app connects to a simulated vehicle over UDP, plays an RTP/H.264 stream,
 * picks both up again after it was frozen the way iOS freezes it in the
 * background, and the vehicle then takes off on command.
 */
async function link(pid, kids) {
  kids.push(spawn(vehicle, ["14550", "1"], { stdio: "ignore" }));
  const source = "testsrc2=size=1280x720:rate=15";
  const codec = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "15", "-b:v", "2500k"];
  kids.push(spawn("ffmpeg", ["-loglevel", "error", "-re", "-f", "lavfi", "-i", source, ...codec, "-bsf:v", "dump_extra", "-f", "rtp", "rtp://127.0.0.1:5600?pkt_size=1200"], { stdio: ["ignore", "ignore", "inherit"] }));
  const connected = await check("vehicle", () =>
    // It listens on UDP 14550 by itself; press Find vehicle if it doesn't yet.
    until("the vehicle", 120000, async () => {
      if (await page(VEHICLE_ON)) return true;
      await page(`const b = document.querySelector("[data-testid=start-connect]"); if (b && !b.disabled) b.click()`);
      await sleep(3000);
      return false;
    }),
  );
  if (!connected) return;
  const plays = await check("video", async () => {
    await videoMoves(70000);
    await shot("fly");
  });
  await check("resume", async () => {
    process.kill(pid, "SIGSTOP");
    await sleep(9000);
    process.kill(pid, "SIGCONT");
    // Longer than reopening the links takes, so what was heard before doesn't count.
    await sleep(6000);
    await until("fresh telemetry after the freeze", 20000, () => page(TELEMETRY_FRESH));
    if (plays) await videoMoves(30000);
  });
  // The other way: commands reach the vehicle over the reopened link.
  await check("takeoff", async () => {
    await until("arming and takeoff", 60000, () => invoke("arm_and_takeoff", { alt: 10 }).then(() => true));
    await until("the vehicle to climb", 40000, async () => (await invoke("fleet_list")).some((v) => v.armed && v.alt_rel > 5));
    await shot("takeoff");
  });
}

/** The demo flies, with its map, plan and camera picture. Apple's reviewer sees this. */
async function demo() {
  const flies = await check("demo", async () => {
    // As on a new phone: without the vehicle's video from before.
    await page(`localStorage.clear()`);
    await launch("demo");
    await until("the demo", 90000, () =>
      page(`
        if ([...document.querySelectorAll("header *")].some((x) => x.textContent === "DEMO")) return true;
        [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Demo" && !b.disabled)?.click();
        return false;`),
    );
    await until("the demo to fly", 90000, async () => (await invoke("fleet_list")).some((v) => v.airborne && v.alt_rel > 5));
    await shot("demo-fly");
  });
  if (!flies) return;
  // Before the map takes its place. Judged last, as the least important.
  const clip = () => page(`const v = document.querySelector("video"); return v && v.videoWidth ? v.currentTime : 0`);
  const camera = await until("the demo's camera picture", 30000, clip)
    .then(async (at) => void (await until("the demo's camera to move", 10000, async () => (await clip()) !== at)))
    .catch(async (e) => {
      const now = `const v = document.querySelector("video"); return v ? { code: v.error?.code, message: v.error?.message, ready: v.readyState, network: v.networkState, size: v.videoWidth, src: v.src.slice(0, 60) } : "no video, " + document.querySelectorAll("canvas").length + " canvases"`;
      return `${e.message}; ${JSON.stringify(await page(now).catch(String))}`;
    });
  await check("map", async () => {
    await page(`document.querySelector("[data-pip-swap]")?.click()`);
    await mapShows();
    await shot("demo-map");
  });
  await check("plan", async () => {
    await page(`document.querySelector("[data-touch-rail] button[aria-label=Plan]").click()`);
    await until("the Plan page", 15000, () => page(`return !!document.querySelector("[data-testid=plan-write]")`));
    await mapShows();
    await shot("demo-plan");
  });
  mark("camera", camera);
}

await main().catch((e) => console.log(e.stack));
for (const c of CHECKS) if (!marked.has(c)) mark(c, "not reached");
// The Mac has little memory: nothing of this may stay, or its own last steps hang.
if (id) await sim("shutdown", id).catch((e) => console.log(String(e)));
await sleep(1000); // Until all is written.
process.exit(0);
