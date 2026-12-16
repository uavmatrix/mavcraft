// Android QR scan check (android.yml, "qr" job): drives the barcode scanner
// plugin the way lib/qrScan.ts does, in a release-built APK in an emulator
// with an emulated back camera, and fails if the app process dies.
//   1. requestPermissions: the system dialog is answered by the shell script
//   2. scan (full screen, QR only): the camera opens and the app stays alive
//   3. cancel: the camera closes and the app stays alive
// Usage: node android_qr.mjs <cdp-url> <out-dir>
// The shell script taps the permission dialog while step 1 waits, and checks the
// process between steps through the marker files this writes.
import { mkdirSync, writeFileSync, existsSync } from "node:fs";

const [cdp = "http://127.0.0.1:9222", out = "android-qr"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mark = (name) => writeFileSync(`${out}/${name}`, String(Date.now()));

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
let closed = false;
ws.onclose = () => {
  closed = true;
  console.log("CDP socket closed (app gone?)");
};
const send = (method, params = {}, ms = 60000) =>
  new Promise((res, rej) => {
    const id = nextId++;
    const timer = setTimeout(() => (waiting.delete(id), rej(new Error(`CDP ${method} timed out`))), ms);
    waiting.set(id, { res: (v) => (clearTimeout(timer), res(v)), rej: (e) => (clearTimeout(timer), rej(e)) });
    ws.send(JSON.stringify({ id, method, params }));
  });
/** Calls a Tauri command in the page; returns {ok, value} or {ok:false, error}. */
const invoke = async (cmd, args, ms) => {
  const expr = `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args ?? {})})
    .then(v => ({ ok: true, value: v }), e => ({ ok: false, error: String(e && e.message || e) }))`;
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, ms);
  return r.result.value;
};

for (let i = 0; i < 60; i++) {
  const r = await send("Runtime.evaluate", { expression: "!!window.__TAURI_INTERNALS__ && document.readyState", returnByValue: true }).catch(() => null);
  if (r?.result?.value === "complete") break;
  await sleep(1000);
}

let ok = true;
mark("perm-start");
const perm = await invoke("plugin:barcode-scanner|request_permissions", {}, 90000).catch((e) => ({ ok: false, error: String(e) }));
console.log("requestPermissions:", JSON.stringify(perm));
if (!perm?.ok || perm.value?.camera !== "granted") ok = false;
mark("perm-done");

if (!closed) {
  // scan() only settles when a code is read or the scan is cancelled: don't await it.
  send("Runtime.evaluate", {
    expression: `window.__qr = window.__TAURI_INTERNALS__.invoke("plugin:barcode-scanner|scan", { windowed: false, formats: ["QR_CODE"] })
      .then(v => ({ ok: true, value: v }), e => ({ ok: false, error: String(e && e.message || e) }))`,
  }).catch(() => {});
  mark("scan-start");
  await sleep(10000);
  const early = await send("Runtime.evaluate", { expression: "Promise.race([window.__qr, new Promise(r => setTimeout(() => r('pending'), 500))])", awaitPromise: true, returnByValue: true }, 10000).catch((e) => ({ result: { value: String(e) } }));
  console.log("scan after 10 s:", JSON.stringify(early.result?.value));
  if (early.result?.value !== "pending") ok = false;
  mark("scan-open");
  const c = await invoke("plugin:barcode-scanner|cancel", {}, 20000).catch((e) => ({ ok: false, error: String(e) }));
  console.log("cancel:", JSON.stringify(c));
  if (!c?.ok) ok = false;
  await sleep(3000);
  mark("cancel-done");
}
if (closed) ok = false;
console.log(ok ? "PASS qr scan" : "FAIL qr scan");
ws.close();
process.exit(ok ? 0 : 1);
