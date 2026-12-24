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
  for (let i = 0; i < 30 && !t; i++) { t = (await fetch("http://127.0.0.1:9222/json").then((r) => r.json()).catch(() => [])).find((x) => x.type === "page"); if (!t) await sleep(1000); }
  ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
}
const js = (code) => new Promise((res) => { const i = ++id; const t = setTimeout(() => res("TIMEOUT"), 20000);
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


const EDGE = `const c=getComputedStyle(document.documentElement);const b=(q)=>{const e=document.querySelector(q);if(!e)return null;const r=e.getBoundingClientRect();return [r.x,r.right].map(Math.round)};return {native:window.MavCraftScreen?.cutout(),safe:['top','right','bottom','left'].map(x=>c.getPropertyValue('--safe-'+x)),rail:b('[data-touch-rail]'),head:b('header'),w:innerWidth}`;
const OPEN = `return {view:document.querySelector('[data-touch-rail] [aria-current=page]')?.title,open:[...document.querySelectorAll('.fixed.inset-0,[role=dialog],.drawer-panel,[data-more-page]')].map(e=>e.getAttribute('aria-label')||e.className.slice(0,30)),toast:document.querySelector('[data-toasts]')?.textContent.slice(0,60)}`;
const back = async (n) => { sh("input keyevent 4"); await sleep(1500); log("back " + n, { top: /oxide/.test(top()) ? "app" : top(), page: await js(OPEN) }); };
sh(`am start -n ${PKG}/.MainActivity`); await attach(); await sleep(15000);
shot("start"); log("open", await js(OPEN)); await back("on the first notice"); shot("after-notice");
for (const o of ["hole", "tall"]) { sh(`cmd overlay enable-exclusive --category com.android.internal.display.cutout.emulation.${o}`); await sleep(5000); log("cutout " + o, await js(EDGE)); shot("cutout-" + o); }
adb("emu", "sensor", "set", "acceleration", "-9.8:0:0"); await sleep(8000); log("turned", sh("dumpsys window displays | grep -oE 'mRotation=[^ ]*' | head -1")); log("edge turned", await js(EDGE)); log("env turned", await js(FACTS)); shot("cutout-turned");
adb("emu", "sensor", "set", "acceleration", "9.8:0:0"); await sleep(6000); log("edge back", await js(EDGE));
await tap(`document.querySelector('[data-more-button] button')`); log("open", await js(OPEN)); shot("more"); await back("on More");
await tap(btn("/connection/i")); log("open", await js(OPEN)); shot("drawer"); await back("on Connections");
await tap(btn("/connection/i")); await tap(`[...document.querySelectorAll('.drawer-panel button')].find(b=>/switch link|add|connect/i.test(b.textContent))`); shot("drawer2");
log("inputs", await js(`return [...document.querySelectorAll('.drawer-panel input')].map(i=>[i.type,i.placeholder,i.getBoundingClientRect().y|0])`));
await tap(`[...document.querySelectorAll('.drawer-panel input')].filter(i=>i.type!=='checkbox'&&i.type!=='range'&&i.getBoundingClientRect().width>40).pop()`); await sleep(2500);
log("ime", ime()); log("facts keyboard", await js(FACTS)); shot("keyboard"); await back("with the keyboard"); log("ime", ime()); await back("drawer again");
await tap(`document.querySelectorAll('[data-touch-rail] button')[2]`); log("open", await js(OPEN)); await back("in Setup");
await back("on Fly, first"); shot("first"); await sleep(500); sh("input keyevent 4"); await sleep(2000); log("second press", top()); shot("second");
sh(`am start -n ${PKG}/.MainActivity`); await sleep(5000); log("again", await js(OPEN)); await back("after coming back"); await sleep(4000); await back("after the wait");
// A finger that holds a stick still.
await js(`const k='mavcraft.settings';const s=JSON.parse(localStorage.getItem(k)||'{}');localStorage.setItem(k,JSON.stringify({...s,virtualSticks:true,mainView:'map'}));localStorage.setItem('mavcraft.beta','{"hide":true}');location.reload()`); await sleep(20000);
await tap(`[...document.querySelectorAll('button')].find(b=>/Demo/.test(b.textContent))`); await sleep(25000); shot("sticks");
await js(`window.__cm=[];addEventListener('contextmenu',e=>window.__cm.push([e.target.className?.toString().slice(0,40),e.defaultPrevented]),true);return 1`);
const hold = async (sel, dx = 0, dy = 0) => { const r = await js(`const e=${sel};if(!e)return null;const r=e.getBoundingClientRect();return [(r.x+r.width/2+${dx})*devicePixelRatio,(r.y+r.height/2+${dy})*devicePixelRatio].map(Math.round)`); log("hold", r); if (Array.isArray(r)) sh(`input swipe ${r[0]} ${r[1]} ${r[0]} ${r[1]} 1800`); await sleep(1200); };
const seen = `return {menu:window.__cm,text:[...document.querySelectorAll('.fixed')].map(e=>e.textContent.slice(0,60))}`;
const stick = `document.querySelector('.touch-none.select-none.rounded-full')`;
// As it was: without the mark, then with it.
await js(`document.querySelectorAll('[data-held]').forEach(e=>e.removeAttribute('data-held'));window.__cm.length=0;return 1`);
await hold(stick, 20, -30); log("stick held, before", await js(seen)); shot("stick-before"); await js(`document.body.click();return 1`); sh("input keyevent 4"); await sleep(1500);
await js(`document.querySelectorAll('.touch-none.select-none.rounded-full').forEach(e=>e.setAttribute('data-held',''));window.__cm.length=0;return 1`);
await hold(stick, 20, -30); log("stick held, after", await js(seen)); shot("stick-after");
await js(`window.__cm.length=0;return 1`); await hold(`document.querySelector('[data-fly-surface]')`, 60, 0); log("map held", await js(`return {menu:window.__cm,text:[...document.querySelectorAll('.fixed')].map(e=>e.textContent.slice(0,60))}`)); shot("map-held"); sh("input keyevent 4"); await sleep(1500);
log("connect", await inv("connect", { url: "tcp:10.0.2.2:5760", adopt: true })); await sleep(15000); shot("connected");
const age = async () => ((await inv("fleet_list")) ?? []).map?.((v) => [v.sysid, v.age_ms]);
log("fleet", await age()); sh("input keyevent 3"); await sleep(45000); sh(`am start -n ${PKG}/.MainActivity`); for (const s of [1, 4]) { await sleep(s * 1000); log("fleet after the background", await age()); } shot("returned");
sh("settings put system font_scale 1.3"); await sleep(6000); shot("font-1.3"); log("process", sh(`pidof ${PKG}`));
process.exit(0);
