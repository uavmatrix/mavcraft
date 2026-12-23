// Drives the simulator test build (ios.yml) on an iPhone and an iPad:
//   node app/e2e/ios_smoke.mjs <MavCraft.app> <vehicle simulator> <out dir> [device ...]
// Checks that the page starts and keeps clear of the camera cutout, connects
// to a simulated vehicle over UDP, plays an RTP/H.264 stream, and picks both up
// again after the app was frozen the way iOS freezes it in the background.
// A simulator shares the Mac's network, so vehicle and video send to 127.0.0.1.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [app, vehicle, out, ...named] = process.argv.slice(2);
const DEVICES = named.length ? named : ["iPhone 17 Pro", "iPad Pro 13-inch (M5)"];
const ID = "com.uavmatrix.mavcraft";
mkdirSync(out, { recursive: true });
const sim = (...a) => execFileSync("xcrun", ["simctl", ...a], { encoding: "utf8" });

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

async function videoMoves(ms) {
  const first = await until("a video picture", ms, () => page(PICTURE));
  return until("the video to move", 10000, async () => {
    const now = await page(PICTURE);
    return now !== 0 && now !== first;
  });
}

async function check(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "");
  const shot = (what) => sim("io", name, "screenshot", join(out, `${slug}-${what}.png`));
  const step = (s) => console.log(`${name}: ${s}`);
  sim("bootstatus", name, "-b");
  sim("install", name, app);
  sim("privacy", name, "grant", "location", ID);
  seen = 0;
  const pid = Number(sim("launch", "--terminate-running-process", `--stdout=${join(out, slug)}.log`, `--stderr=${join(out, slug)}.err`, name, ID).split(":").pop());
  const kids = [];
  try {
    await until("the page", 90000, () => seen > 0);
    const facts = await page(`
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.body.append(probe);
      const p = getComputedStyle(probe);
      const safe = [p.paddingTop, p.paddingRight, p.paddingBottom, p.paddingLeft].map(parseFloat);
      probe.remove();
      const r = document.getElementById("root").getBoundingClientRect();
      const avc = "VideoDecoder" in window && (await VideoDecoder.isConfigSupported({ codec: "avc1.42e01f" })).supported;
      const d = document.documentElement.dataset;
      return { ua: navigator.userAgent, page: [innerWidth, innerHeight], safe, root: [r.top, innerWidth - r.right, innerHeight - r.bottom, r.left], ios: "ios" in d, phone: "phone" in d, avc, webgl2: !!document.createElement("canvas").getContext("webgl2") };`);
    console.log(JSON.stringify({ name, ...facts }));
    if (!facts.ios) throw new Error("not recognised as an iPhone or iPad");
    if (facts.phone !== name.startsWith("iPhone")) throw new Error("phone and tablet mixed up");
    if (facts.page[0] < facts.page[1]) throw new Error("not in landscape");
    if (facts.root.some((x, i) => Math.abs(x - facts.safe[i]) > 1)) throw new Error("the app doesn't fill the safe area");
    if (facts.phone && !facts.safe[3]) throw new Error("no safe area at the camera cutout");
    if (!facts.avc) throw new Error("no H.264 decoder");
    // The alpha notice.
    await until("the start screen", 20000, () => page(`document.querySelector(".z-2900 .btn-primary")?.click(); return !!document.querySelector("[data-testid=start-connect]") && !document.querySelector(".z-2900")`));
    await sleep(2000);
    shot("start");
    step("start screen");

    kids.push(spawn(vehicle, ["14550", "1"], { stdio: "ignore" }));
    const picture = "testsrc2=size=1280x720:rate=30";
    const codec = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "30", "-b:v", "2500k"];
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
    shot("fly");
    step("video plays");

    // Frozen like in the background, then running again.
    process.kill(pid, "SIGSTOP");
    await sleep(9000);
    process.kill(pid, "SIGCONT");
    // Longer than reopening the links takes, so what was heard before doesn't count.
    await sleep(6000);
    await until("fresh telemetry after the freeze", 20000, () => page(TELEMETRY_FRESH));
    await videoMoves(30000);
    shot("resumed");
    step("vehicle and video are back after 9 s in the background");
    await page(`document.querySelectorAll("nav button")[1].click()`);
    await sleep(3000);
    shot("plan");
  } catch (e) {
    shot("failed");
    console.log(await page(`return document.body.innerText.slice(0, 1500)`).catch((x) => String(x)));
    throw e;
  } finally {
    for (const k of kids) k.kill();
    sim("terminate", name, ID);
  }
}

const failed = [];
// Started together, checked one by one: they share the Mac's ports.
for (const d of DEVICES) {
  try {
    sim("boot", d);
  } catch (e) {
    console.log(String(e.stderr ?? e));
  }
}
for (const d of DEVICES) {
  await check(d).catch((e) => {
    console.error(`${d} FAILED: ${e.message}`);
    failed.push(d);
  });
}
writeFileSync(join(out, "result.json"), JSON.stringify({ devices: DEVICES, failed }));
process.exit(failed.length ? 1 : 0);
