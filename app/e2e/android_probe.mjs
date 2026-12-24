import { execFileSync, execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const out = process.argv[2]; const PKG = "com.uavmatrix.oxide";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adb = (...a) => { try { return execFileSync("adb", a, { encoding: "utf8", timeout: 60000 }).trim(); } catch (e) { return "ERR " + e.message.slice(0, 300); } };
const sh = (c) => adb("shell", c);
const log = (n, v) => console.log(`## ${n}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
let n = 0;
function shot(name) {
  name = `${String(++n).padStart(2, "0")}-${name}`;
  try {
    const png = execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 1 << 26 });
    writeFileSync(`${out}/${name}.png`, png);
    execSync(`ffmpeg -loglevel error -y -i ${out}/${name}.png -vf scale=1200:-1 -q:v 5 ${out}/${name}.jpg || convert ${out}/${name}.png -resize 1200 -quality 70 ${out}/${name}.jpg`);
    const lines = readFileSync(`${out}/${name}.jpg`).toString("base64").match(/.{1,4000}/g);
    console.log(`::group::${name}\n${lines.map((l) => `@@${name}.jpg ${l}`).join("\n")}\n::endgroup::`);
  } catch (e) { log("shot failed " + name, e.message.slice(0, 300)); }
}
let ws, waiting = new Map(), id = 0;
async function attach() {
  let sock = "";
  for (let i = 0; i < 60 && !sock; i++) { sock = sh("cat /proc/net/unix").match(/webview_devtools_remote_\d+/g)?.pop() ?? ""; if (!sock) await sleep(2000); }
  adb("forward", "tcp:9222", `localabstract:${sock}`);
  let t;
  for (let i = 0; i < 30 && !t; i++) { t = (await fetch("http://127.0.0.1:9222/json").then((r) => r.json()).catch(() => [])).filter((x) => x.type === "page" && /tauri|localhost/.test(x.url)).shift(); if (!t) await sleep(1000); }
  ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
}
const js = (code) => new Promise((res) => { const i = ++id; const t = setTimeout(() => res("TIMEOUT"), 9000);
  waiting.set(i, (m) => { clearTimeout(t); res(m.result?.exceptionDetails ? "ERR " + JSON.stringify(m.result.exceptionDetails).slice(0, 400) : m.result?.result?.value); });
  ws.send(JSON.stringify({ id: i, method: "Runtime.evaluate", params: { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true } })); });
const FACTS = `const p=document.createElement('div');p.style.cssText='position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';document.body.append(p);const c=getComputedStyle(p);const env=[c.paddingTop,c.paddingRight,c.paddingBottom,c.paddingLeft];p.remove();const r=document.getElementById('root').getBoundingClientRect();const a=document.activeElement;const ar=a?.getBoundingClientRect();return {in:[innerWidth,innerHeight],vv:[visualViewport.width,visualViewport.height,visualViewport.offsetTop],dpr:devicePixelRatio,screen:[screen.width,screen.height],env,root:[r.x,r.y,r.width,r.height],phone:'phone' in document.documentElement.dataset,active:a?.tagName+' '+(a?.id||a?.placeholder||''),ar:ar&&[ar.x,ar.y,ar.width,ar.height],scrollY,ua:navigator.userAgent}`;
const top = () => sh("dumpsys activity activities | grep -E 'topResumedActivity|ResumedActivity' | head -2");
const ime = () => sh("dumpsys input_method | grep -E 'mInputShown' | head -1");
/** Centre of an element in device pixels. */
async function tap(sel) {
  const r = await js(`const e=(${sel});if(!e)return null;const r=e.getBoundingClientRect();return [(r.x+r.width/2)*devicePixelRatio,(r.y+r.height/2)*devicePixelRatio]`);
  if (!Array.isArray(r)) return log("tap target missing", sel);
  sh(`input tap ${Math.round(r[0])} ${Math.round(r[1])}`); await sleep(1500);
}
const btn = (re) => `[...document.querySelectorAll('button,[role=button],a')].find(b=>${re}.test((b.title||'')+' '+(b.getAttribute('aria-label')||'')+' '+b.textContent)&&b.getBoundingClientRect().width)`;
const buttons = () => js(`return [...document.querySelectorAll('button')].filter(b=>b.getBoundingClientRect().width).map(b=>(b.title||b.getAttribute('aria-label')||b.textContent).slice(0,30)).join(' | ')`);
const inv = (c, a = {}) => js(`return await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(c)},${JSON.stringify(a)}).then(v=>v,e=>({err:e}))`);



const OPEN = `return {mark:window.__mark??null,view:document.querySelector('[data-touch-rail] [aria-current=page]')?.title,open:[...document.querySelectorAll('.fixed.inset-0,[role=dialog],.drawer-panel,[data-more-page]')].map(e=>e.getAttribute('aria-label')||e.className.slice(0,30)),toast:document.querySelector('[data-toasts]')?.textContent.slice(0,60)}`;
const TEXT = `const e=document.createElement('span');e.textContent='MavCraft text size';e.style.cssText='position:fixed;visibility:hidden;font-size:20px;white-space:nowrap';document.body.append(e);const w=e.getBoundingClientRect();e.remove();return {w:Math.round(w.width),h:Math.round(w.height),dpr:devicePixelRatio,in:[innerWidth,innerHeight]}`;
const facts = async (n) => { log(n, { page: await js(OPEN), text: await js(TEXT), cfg: sh("dumpsys activity activities | grep -oE 'CurrentConfiguration=[^ ]* [^ ]* [^ ]* [^ ]* [^ ]* [^ ]* [^ ]* [^ ]* [^ ]* [^ ]*' | head -1"), pid: sh(`pidof ${PKG}`) }); };
const back = async (n) => { sh("input keyevent 4"); await sleep(1500); log("back " + n, { top: /oxide/.test(top()) ? "app" : top(), page: await js(OPEN) }); };
sh(`am start -n ${PKG}/.MainActivity`); await attach(); await sleep(15000);
await js(`window.__mark='same page';localStorage.setItem('mavcraft.beta','{"hide":true}');return 1`);
await back("on the first notice"); await facts("start"); shot("start");
sh("settings put system font_scale 1.3"); await sleep(6000); await facts("font 1.3"); shot("font-1.3");
await tap(`document.querySelector('[data-more-button] button')`); log("open", await js(OPEN)); shot("more-1.3"); await back("on More, font 1.3"); shot("back-1.3");
sh("settings put system font_scale 1.0"); await sleep(5000); await facts("font 1.0");
const d = sh("wm density"); log("density", d); sh("wm density 480"); await sleep(6000); await facts("display size 480"); shot("density"); await tap(`document.querySelectorAll('[data-touch-rail] button')[2]`); await back("in Setup, display size 480"); sh("wm density reset"); await sleep(5000); await facts("display size back");
sh("settings put secure font_weight_adjustment 300"); await sleep(5000); await facts("bold text"); sh("settings put secure font_weight_adjustment 0"); await sleep(3000);
writeFileSync(`${out}/pad.json`, ['{"id":1,"command":"register","name":"Pad","vid":1118,"pid":654,"bus":"usb","configuration":[{"type":"UI_SET_EVBIT","data":["EV_KEY"]},{"type":"UI_SET_KEYBIT","data":["BTN_A","BTN_B","BTN_X","BTN_Y","KEY_UP","KEY_DOWN","KEY_LEFT","KEY_RIGHT","KEY_ENTER","BTN_DPAD_UP","BTN_DPAD_DOWN","BTN_DPAD_LEFT","BTN_DPAD_RIGHT"]}]}', '{"id":1,"command":"delay","duration":12000}'].join("\n"));
adb("push", `${out}/pad.json`, "/data/local/tmp/pad.json"); const pad = import("node:child_process").then((c) => new Promise((r) => c.exec("adb shell uinput /data/local/tmp/pad.json", { timeout: 30000 }, (e, o, x) => r(`${o} ${x}`.slice(0, 300)))));
await sleep(6000); await facts("gamepad in"); log("pad", await pad); await sleep(3000); await facts("gamepad out");
// The page made again keeps the size it was given; a fresh start reads it from Android.
sh("settings put system font_scale 1.3"); await sleep(4000); sh(`am force-stop ${PKG}`); sh(`am start -n ${PKG}/.MainActivity`); await sleep(5000); await attach(); await sleep(12000); await facts("started at 1.3"); shot("fresh-1.3");
sh("settings put system font_scale 1.0"); process.exit(0);
