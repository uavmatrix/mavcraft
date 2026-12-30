import { execFileSync, execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const out = process.argv[3]; const PKG = "com.uavmatrix.oxide";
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



const click = async (sel) => log("click", await js(`const e=${sel};if(!e)return "missing";e.scrollIntoView({block:"center"});return (e.title||e.textContent).slice(0,40)`)) ?? (await sleep(400), await tap(sel));
const folder = `[...document.querySelectorAll('button')].filter(b=>b.querySelector('.lucide-folder-open')&&b.getBoundingClientRect().width).map(b=>b.title||b.textContent)`;
const pics = `[...document.querySelectorAll('button')].find(b=>b.querySelector('.lucide-folder-open')&&b.getBoundingClientRect().width)`;
sh(`am start -n ${PKG}/.MainActivity`); await attach(); await sleep(15000);
sh("settings put system accelerometer_rotation 0"); sh("settings put system user_rotation 1"); await sleep(5000);
await js(`localStorage.setItem('mavcraft.beta','{"hide":true}');location.reload()`); await sleep(15000);
log("connect", await inv("connect", { url: "tcp:10.0.2.2:5760", adopt: true })); await sleep(25000); shot("connected");
log("buttons", await buttons());
await tap(`document.querySelector('[data-more-button] button')`); shot("more"); log("buttons", await buttons());
await tap(`[...document.querySelectorAll('button')].filter(b=>/^Logs/.test((b.title||b.textContent).trim())&&b.getBoundingClientRect().width).pop()`); await sleep(5000); shot("logs");
log("folder buttons", await js(`return ${folder}`)); log("top before", top());
await click(pics); await sleep(3000); log("top after", top()); shot("logs-after-tap");
log("toast", await js(`return document.querySelector('[data-toasts]')?.textContent.slice(0,100)`));
log("open_log_folder", await js(`const m=await import('/src/lib/core.ts').catch(()=>null);return m?'module':'no module'`));
log("logs_open_folder", await inv("logs_open_folder", {}));
log("all buttons", await buttons());
await tap(`document.querySelector('[data-more-button] button')`); await sleep(1000);
await tap(`[...document.querySelectorAll('button')].filter(b=>/^(App|Settings)/.test((b.title||b.textContent).trim())&&b.getBoundingClientRect().width).pop()`); await sleep(4000); shot("app"); log("buttons", await buttons());
process.exit(0);
