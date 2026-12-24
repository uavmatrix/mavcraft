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

sh("wm size"); log("wm", sh("wm size; wm density")); log("webview", sh("dumpsys webviewupdate | grep -i 'current webview'"));
sh(`am start -n ${PKG}/.MainActivity`); await attach(); await sleep(15000);
log("facts start", await js(FACTS)); shot("start"); log("buttons", await buttons());
// Screen with a camera cutout, both ways round.
for (const o of ["hole", "tall"]) {
  log("overlay", sh(`cmd overlay enable-exclusive --category com.android.internal.display.cutout.emulation.${o}`));
  await sleep(4000); log("cutout " + o, sh("dumpsys window displays | grep -oE 'DisplayCutout\\{insets=[^}]*' | head -1")); log("facts " + o, await js(FACTS)); shot("cutout-" + o);
}
adb("emu", "sensor", "set", "acceleration", "-9.8:0:0"); await sleep(5000); log("turned", sh("dumpsys window displays | grep -oE 'mRotation=[^ ]*' | head -1")); log("facts turned", await js(FACTS)); shot("cutout-turned");
adb("emu", "sensor", "set", "acceleration", "9.8:0:0"); await sleep(5000); log("facts back", await js(FACTS));
// Connect.
log("connect", await inv("connect", { url: "tcp:10.0.2.2:5760", adopt: true })); await sleep(25000);
shot("connected"); log("buttons", await buttons());
// Keyboard: the Connections drawer's address field.
await tap(btn("/connection/i")); await sleep(1500); shot("drawer"); log("buttons drawer", await buttons());
const inputs = await js(`return [...document.querySelectorAll('input')].map(i=>[i.type,i.placeholder,i.getBoundingClientRect().y|0,i.getBoundingClientRect().width|0])`); log("inputs", inputs);
await tap(`[...document.querySelectorAll('input')].filter(i=>i.type!=='checkbox'&&i.type!=='range'&&i.getBoundingClientRect().width>40).pop()`); await sleep(2500);
log("ime", ime()); log("facts keyboard", await js(FACTS)); shot("keyboard");
sh("input keyevent 4"); await sleep(1500); log("ime after back 1", ime()); log("top", top());
sh("input keyevent 4"); await sleep(2500); log("top after back 2 (drawer open)", top()); shot("back-with-drawer");
sh(`am start -n ${PKG}/.MainActivity`); await sleep(4000);
log("vehicle", ((await inv("fleet_list")) ?? []).map?.((v) => [v.sysid, v.age_ms]));
// In the background for 60 s with a link and a video.
await js(`const k='mavcraft.settings';const s=JSON.parse(localStorage.getItem(k)||'{}');localStorage.setItem(k,JSON.stringify({...s,videoUrl:'udp://0.0.0.0:5600',videoAutoStart:true,mainView:'video'}));location.reload()`); await sleep(20000);
const PIC = `const v=[...document.querySelectorAll("canvas")].find(c=>c.width===1280&&c.height===720);if(!v)return 0;const c=document.createElement("canvas");c.width=64;c.height=36;const g=c.getContext("2d");g.drawImage(v,0,0,64,36);return g.getImageData(0,0,64,36).data.reduce((h,x)=>(h*31+x)|0,7)`;
const moves = async () => { const a = await js(PIC); await sleep(1500); return [a, await js(PIC)]; };
log("video moves", await moves()); shot("video");
sh("input keyevent 3"); await sleep(60000); sh(`am start -n ${PKG}/.MainActivity`);
for (const s of [1, 4, 10]) { await sleep(s * 1000); log(`back after ${s}s`, { v: ((await inv("fleet_list")) ?? []).map?.((v) => [v.sysid, v.age_ms]), video: await moves(), top: top() }); }
shot("returned");
// Large text in Android's settings.
sh("settings put system font_scale 1.3"); await sleep(5000); log("facts font 1.3", await js(FACTS)); shot("font-1.3");
await tap(btn("/connection/i")); await sleep(1500); shot("font-1.3-drawer");
sh("settings put system font_scale 1.0"); await sleep(3000);
log("process", sh(`pidof ${PKG}`));
process.exit(0);
