// Drives the simulator test build (ios.yml) on an iPhone and an iPad:
//   node app/e2e/ios_smoke.mjs <MavCraft.app> <vehicle simulator> <out dir> <device> <demo|link>
// Two parts for each device, so GitHub's page shows how far a run is:
//   demo: the page starts and keeps clear of the camera cutout, and the demo
//         flies with its camera picture, map and plan.
//   link: the app connects to a simulated vehicle over UDP, plays an RTP/H.264
//         stream, picks both up again after it was frozen the way iOS freezes
//         it in the background, and the vehicle then takes off on command.
// A simulator shares the Mac's network, so vehicle and video send to 127.0.0.1.
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [app, vehicle, out, DEVICE, PART] = process.argv.slice(2);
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
/** The simulator called `name` on the newest iOS: the Mac has one of each name per iOS version. */
async function find(name) {
  const { devices } = JSON.parse(await run("xcrun", ["simctl", "list", "devices", "available", "--json"], 120000));
  const version = (os) => os.match(/iOS-(\d+)-(\d+)/)?.slice(1).map(Number) ?? [0, 0];
  const all = Object.entries(devices)
    .flatMap(([os, list]) => list.filter((d) => d.name === name).map((d) => ({ udid: d.udid, v: version(os) })))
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
/** Turns the simulator on its side, like the app is used. Only its window's menu can. */
async function turn(id) {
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

const page = (js, ms = 15000) =>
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

async function check(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "");
  const shot = async (what) => {
    const png = join(out, `${slug}-${what}.png`);
    await sim("io", id, "screenshot", png);
    await toLog(png);
  };
  const step = (s) => console.log(`${name}: ${s}`);
  /** Fails the test, after the rest of it ran: a free Mac is rare, so one run should tell as much as it can. */
  const problems = [];
  const problem = (s) => {
    problems.push(s);
    step(`PROBLEM: ${s}`);
  };
  const id = await find(name);
  await boot(id);
  step("simulator is up");
  if (PART === "demo") {
    // An iPad stays upright otherwise, with the app small in the middle; an iPhone turns the app itself.
    if (!name.startsWith("iPhone"))
      await turn(id).then(
        () => step("turned on its side"),
        (e) => console.log(`::warning::${name}: still upright: ${e.message}`),
      );
    await run("xcrun", ["simctl", "install", id, app], 180000);
    await sim("privacy", id, "grant", "location", ID);
  }
  const launch = async () => {
    seen = 0;
    const said = await sim("launch", "--terminate-running-process", `--stdout=${join(out, slug)}-${PART}.log`, `--stderr=${join(out, slug)}-${PART}.err`, id, ID);
    return Number(said.split(":").pop());
  };
  const pid = await launch();
  step("app started");
  const kids = [];
  try {
    await until("the page", 90000, () => seen > 0);
    await sleep(4000); // Until iOS has turned the screen.
    const facts = await page(`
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
      return { ua: navigator.userAgent, page: [innerWidth, innerHeight], safe, env, native, root: [r.top, innerWidth - r.right, innerHeight - r.bottom, r.left], ios: "ios" in d, phone: "phone" in d, avc, webgl2: !!document.createElement("canvas").getContext("webgl2") };`);
    console.log(JSON.stringify({ name, ...facts }));
    if (!facts.ios) throw new Error("not recognised as an iPhone or iPad");
    if (facts.phone !== name.startsWith("iPhone")) throw new Error("phone and tablet mixed up");
    if (facts.page[0] < facts.page[1]) throw new Error("not in landscape");
    if (facts.root.some((x, i) => Math.abs(x - facts.safe[i]) > 1)) problem("the app doesn't fill the safe area");
    if (facts.phone && !facts.safe[3]) problem("no safe area at the camera cutout");
    if (!facts.avc) throw new Error("no H.264 decoder");
    if (PART === "demo") {
      await until("the start screen", 20000, () => page(`return !!document.querySelector("[data-testid=start-connect]")`));
      if (await page(`return /\\b(alpha|beta)\\b/i.test(document.body.innerText)`)) problem("the App Store takes no app that calls itself alpha or beta");
      await shot("start");
      step("start screen");
      await demo(shot, step);
      if (problems.length) throw new Error(problems.join("; "));
      return;
    }

    kids.push(spawn(vehicle, ["14550", "1"], { stdio: "ignore" }));
    const picture = "testsrc2=size=1280x720:rate=15";
    const codec = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "15", "-b:v", "2500k"];
    kids.push(spawn("ffmpeg", ["-loglevel", "error", "-re", "-f", "lavfi", "-i", picture, ...codec, "-bsf:v", "dump_extra", "-f", "rtp", "rtp://127.0.0.1:5600?pkt_size=1200"], { stdio: ["ignore", "ignore", "inherit"] }));
    // It listens on UDP 14550 by itself; press Find vehicle if it doesn't yet.
    await until("the vehicle", 60000, async () => {
      if (await page(VEHICLE_ON)) return true;
      await page(`const b = document.querySelector("[data-testid=start-connect]"); if (b && !b.disabled) b.click()`);
      await sleep(3000);
      return false;
    });
    step("vehicle connected");
    await videoMoves(70000);
    await sleep(3000);
    await shot("fly");
    step("video plays");

    // Frozen like in the background, then running again.
    process.kill(pid, "SIGSTOP");
    await sleep(9000);
    process.kill(pid, "SIGCONT");
    // Longer than reopening the links takes, so what was heard before doesn't count.
    await sleep(6000);
    await until("fresh telemetry after the freeze", 20000, () => page(TELEMETRY_FRESH));
    await videoMoves(30000);
    await shot("resumed");
    step("vehicle and video are back after 9 s in the background");

    // The other way: commands reach the vehicle over the reopened link.
    await until("arming and takeoff", 60000, () => invoke("arm_and_takeoff", { alt: 10 }).then(() => true));
    await until("the vehicle to climb", 40000, async () => (await invoke("fleet_list")).some((v) => v.armed && v.alt_rel > 5));
    await shot("takeoff");
    step("took off on command");
    if (problems.length) throw new Error(problems.join("; "));
  } catch (e) {
    await shot("failed").catch((x) => console.log(String(x)));
    console.log(await page(`return document.body.innerText.slice(0, 1500)`).catch((x) => String(x)));
    throw e;
  } finally {
    for (const k of kids) k.kill();
    // The Mac has little memory: nothing of this part may stay for the next.
    await sim("terminate", id, ID).catch(() => {});
    if (PART === "link") await sim("shutdown", id).catch((e) => console.log(String(e)));
  }
}

/** The demo flies, with its camera picture, map and plan. */
async function demo(shot, step) {
  await until("the demo", 40000, () =>
    page(`
      if ([...document.querySelectorAll("span")].some((x) => x.textContent === "DEMO")) return true;
      [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Demo" && !b.disabled)?.click();
      return false;`),
  );
  const clip = () => page(`const v = document.querySelector("video"); return v && v.videoWidth ? v.currentTime : 0`);
  await until("the demo's camera picture", 40000, clip);
  const before = await clip();
  await until("the demo's camera to move", 10000, async () => (await clip()) !== before);
  await until("the demo to fly", 90000, async () => (await invoke("fleet_list")).some((v) => v.airborne && v.alt_rel > 5));
  await sleep(20000); // Until they are on their way.
  await shot("demo-fly");
  await page(`document.querySelector("button[title^='Swap']")?.click()`);
  await mapShows();
  await sleep(5000);
  await shot("demo-map");
  await page(`document.querySelectorAll("nav button")[1].click()`);
  await until("the Plan page", 15000, () => page(`return !!document.querySelector("[data-testid=plan-write]")`));
  await mapShows();
  await sleep(5000);
  await shot("demo-plan");
  step("the demo flies, with camera, map and plan");
}

await check(DEVICE).catch(async (e) => {
  // As a note on the run too: that stays when a frozen Mac takes its log with it.
  console.log(`::error title=${DEVICE}, ${PART}::${e.message.replaceAll("\n", " ").slice(0, 500)}`);
  await sleep(1000); // Until it is written.
  process.exit(1);
});
process.exit(0);
