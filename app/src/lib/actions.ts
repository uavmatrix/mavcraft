import i18n from "../i18n";
import { applySigning } from "./signing";
import { core, isCoreError, onCoreEvent, subscribeTelemetry, type CoreEvent, type StatusText } from "./core";
import { clearCompassCal, resetCompassCal, watchCompassReboots } from "./compassReboot";
import { resetMspRestart, watchMspRestarts } from "./mspRestart";
import { noteParamChanged, onlyFrameParams, noteParamsLoaded, noteRestarted, noteVehicleKind, resetFrameBoot, trackReboot } from "./frameReboot";
import { onRebootSent } from "./rebootWatch";
import { forgetVehicle, forgetVehicles, missionRefusalText } from "./planOnVehicle";
import { carryLogItem, dropVehicleTexts, endLinkLoss, isMuted, logItemFor, useMessagePrefs } from "./messageLog";
import { clearLiveVehicle, live, useApp, vehicleSwitches } from "./store";
import { allowRemoved, closeIfRemoved, holdOpenLinks, restoreOtherLinks, useSavedFleets } from "./savedFleets";
import { isStale } from "./staleness";
import { watchScriptingEnable } from "./scripts";
import { scheduleVideoDetect } from "./video";
import { px4Defaults } from "./px4";
import { demoMuted, demoStarting, onDemoVehicle, unmuteDemo, wireDemo } from "./demo";
import { alertText, startTrafficBridge } from "./traffic";
import { flightToasts, fmtAltitude, isHighAlt } from "./flight";
import { clearAutopilotTexts, noteAutopilotText, useHealth } from "./autopilotChecks";
import { linkLabel } from "./linkLabel";
import { dropParamDraft, dropTypedParams } from "./paramDraft";
import { lossTold, returnTold } from "./linkNews";
import { fleetLive, vehicleName as vehicleLabel } from "./fleet";

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

// Any reboot sent from this window: once accepted, the frame values on the
// vehicle are the ones it runs (lib/frameReboot.ts).
onRebootSent((sent) => trackReboot(sent, useApp.getState().paramsOf, useApp.getState().params));

/** Errno values ArduPilot (ChibiOS/newlib) and PX4 (NuttX) send in a MAVFTP NAK. */
const FTP_ERRNO: Record<number, string> = {
  1: "denied",
  5: "io",
  12: "nomem",
  13: "denied",
  16: "busy",
  23: "toomany",
  24: "toomany",
  28: "nocard",
  30: "readonly",
  39: "notempty",
  90: "notempty",
};

/** Plain words for a MAVFTP failure ("ftp errno 28", "ftp file_not_found"), or null. */
export function ftpErrorText(detail: string): string | null {
  const m = /^ftp (?:errno (\d+)|(\w+))$/.exec(detail);
  if (!m) return null;
  if (m[1] !== undefined) {
    const n = Number(m[1]);
    const key = FTP_ERRNO[n];
    return key ? t(`ftpErrors.${key}`) : t("ftpErrors.errno", { n });
  }
  const key = `ftpErrors.${m[2]}`;
  return i18n.exists(key) ? t(key) : null;
}

/** What the core waited for (its own English words) when no answer from the
 *  autopilot is all there is to say. "calibration" is also a motor test. */
const NO_ANSWER = new Set(["file transfer", "command", "calibration", "compass-motor calibration stop", "parameter read", "parameter write"]);

/** The text a missing answer is muted and silenced by: which one it was. The
 *  shown sentence is the same for all, and muting one must not hide the others. */
const noAnswerRaw = (e: unknown) => (isCoreError(e) && e.code === "timeout" && e.detail ? `${t("errors.timeout")}: ${e.detail}` : undefined);

/**
 * What to do about a refusal the vehicle explained in its own, terse words
 * (ArduPilot), as an i18n key under errors.hint, or null.
 */
export function refusalHint(why: string): string | null {
  if (/requires position|need position|position estimate|bad position/i.test(why)) return "errors.hint.position";
  if (/missing takeoff/i.test(why)) return "errors.hint.takeoff";
  // ArduCopter: AUTO's own check said nothing more. An empty mission is one
  // cause, a missing takeoff (said separately) another: name both, guess neither.
  if (/mode change to auto failed: init failed/i.test(why)) return "errors.hint.autoInit";
  if (/(gyros|accels) inconsistent|gyros? not (healthy|calibrated)|accels? not healthy/i.test(why)) return "errors.hint.imu";
  return null;
}

export function errorText(e: unknown): string {
  if (isCoreError(e) && e.code === "mission_rejected") return missionRefusalText(e.detail).text;
  // The shell sends a core error's several details as one JSON text
  // ('["serial:COM5:57600","Access is denied"]'): read them back as a list.
  if (isCoreError(e) && typeof e.detail === "string" && e.detail.startsWith("[")) {
    try {
      const d: unknown = JSON.parse(e.detail);
      if (Array.isArray(d)) e = { ...e, detail: d.map(String) };
    } catch {
      /* plain text that starts with "[" */
    }
  }
  if (isCoreError(e) && e.code === "rejected" && typeof e.detail === "string") {
    const friendly = ftpErrorText(e.detail);
    if (friendly) return friendly;
    const hint = refusalHint(e.detail);
    if (hint) return `${t("errors.rejected")}: ${e.detail}. ${t(hint)}`;
    // No reason from the vehicle: say what its answer means.
    const result = /^MAV_RESULT_(\w+)$/.exec(e.detail);
    if (result) {
      const key = `errors.mavResult.${result[1]}`;
      return i18n.exists(key) ? t(key) : t("errors.rejected");
    }
  }
  // Setup, Parameters and Tools: which drone a refused command was for (lib/setupVehicle.ts).
  if (isCoreError(e) && e.code === "wrong_vehicle") {
    const id = Number(e.detail);
    return id > 0 ? t("errors.wrong_vehicle", { name: vehicleLabel(id) }) : t("errors.wrong_vehicle_any");
  }
  if (isCoreError(e) && e.code === "active_locked") {
    // [sysid, what], as the core's JSON (the shell passes it on as text).
    let d: unknown = e.detail;
    if (typeof d === "string") {
      try {
        d = JSON.parse(d);
      } catch {
        d = [];
      }
    }
    const [id, what] = Array.isArray(d) ? d : [];
    const whatKey = `setupVehicle.what.${what}`;
    return t("errors.active_locked", { name: vehicleLabel(Number(id)), what: i18n.exists(whatKey) ? t(whatKey) : String(what) });
  }
  if (isCoreError(e) && e.code === "timeout" && NO_ANSWER.has(String(e.detail))) {
    return t("ftpErrors.timeout");
  }
  if (isCoreError(e)) {
    const key = `errors.${e.code}`;
    const base = i18n.exists(key) ? t(key) : e.code;
    // Firmware errors read as a whole sentence; the core's detail goes in where the text wants it.
    if (e.code.startsWith("fw_") && i18n.exists(key)) return t(key, { detail: Array.isArray(e.detail) ? e.detail.join(", ") : (e.detail ?? "") });
    if (e.code === "open" && Array.isArray(e.detail)) {
      // detail: [link url, OS error]
      const [url, why] = e.detail.map(String);
      const port = url.startsWith("serial:") ? url.slice(7).replace(/:\d+$/, "") : url;
      if (/access is denied|permission denied|busy|in use/i.test(why)) return t("errors.portBusy", { port });
      if (/not found|cannot find|no such file/i.test(why)) return t("errors.portGone", { port });
      return `${base} ${port}: ${why}`;
    }
    return e.detail ? `${base}: ${Array.isArray(e.detail) ? e.detail.join(", ") : e.detail}` : base;
  }
  return String(e);
}

/** The last refusal that popped up: the vehicle's reason it quotes, and the pop-up's text. */
let refusal = { why: "" as unknown, shown: "", at: 0 };

/**
 * The vehicle says why it refuses in a text of its own, just before or after
 * its answer. The refusal's pop-up quotes that text, so the text alone doesn't
 * pop up as well. It stays in the Messages panel, and in a card with other texts.
 */
function oneRefusal(shown: string, why: unknown) {
  refusal = { why, shown, at: Date.now() };
  const { toasts, t: now, dismissToast } = useApp.getState();
  if (!refusalUp()) return;
  // Another vehicle's own text stays, even with the same words.
  for (const x of toasts) if (x.autopilot && x.raw === why && (x.lines?.length ?? 1) === 1 && ofActive(x.sysid, now?.sysid)) dismissToast(x.id);
}

const ofActive = (sysid: number | null, active: number | undefined) => sysid === null || active === undefined || sysid === active;
const refusalUp = () => useApp.getState().toasts.some((x) => x.text === refusal.shown && !x.autopilot);

/** Pop up why a core call failed. A refusal is the vehicle's answer to a command; anything else is the app's. */
export function toastFailure(e: unknown) {
  const refused = isCoreError(e) && e.code === "rejected";
  useApp.getState().toast("error", errorText(e), { source: refused ? "command" : "app", raw: noAnswerRaw(e) });
  if (refused) oneRefusal(errorText(e), e.detail);
}

/** Run a core call; show an error toast on failure and an optional success toast. */
export async function run<T>(p: Promise<T>, okKey?: string, okVars?: Record<string, unknown>): Promise<T | undefined> {
  try {
    const r = await p;
    if (okKey) useApp.getState().toast("ok", t(okKey, okVars));
    return r;
  } catch (e) {
    toastFailure(e);
    return undefined;
  }
}

/** Save through a file dialog: says so, and is true, only when a file was picked. */
export async function runSave(p: Promise<boolean>, okKey: string): Promise<boolean> {
  const saved = (await run(p)) === true;
  if (saved) useApp.getState().toast("ok", t(okKey));
  return saved;
}

/** The same for a plan (core.planSave): says it when the file has no fence and rally points. */
export async function runPlanSave(p: Promise<boolean | null>): Promise<boolean> {
  const leftOut = await run(p);
  if (typeof leftOut !== "boolean") return false;
  useApp.getState().toast(leftOut ? "warn" : "ok", t(leftOut ? "plan.savedNoGeo" : "plan.saved"));
  return true;
}

/** ArduPilot sends every word of its accelerometer calibration as a critical
 *  text meant for a console: "Place vehicle level and press any key." and, when
 *  it ended, "Calibration successful" or "cancelled". None is an error, and the
 *  calibration page says it all itself. */
const isAccelCalTalk = (text: string) => /^(place vehicle .*press any key|calibration (successful|cancelled))\.?$/i.test(text.trim());

/** Pop up an autopilot text as the Messages settings say; a click opens its row. */
export function popAutopilot(m: StatusText) {
  const s = useApp.getState();
  const text = m.from ? m.from.text : m.text;
  if (isMuted(text) || isAccelCalTalk(text)) return;
  const kind = m.severity <= 3 ? "error" : m.severity === 4 ? "warn" : "info";
  const it = logItemFor(m);
  const sysid = it?.sysid ?? m.from?.sysid ?? null;
  // The refusal that just popped up quotes it already.
  if (text === refusal.why && Date.now() - refusal.at < 1000 && ofActive(sysid, s.t?.sysid) && refusalUp()) return;
  s.toast(kind, m.text, { item: it?.id, source: "autopilot", popupFrom: useMessagePrefs.getState().autopilotPopupFrom, raw: text, sysid, severity: m.severity, group: autopilotGroup(m, sysid) });
}

/**
 * Which card an autopilot text folds into: one per vehicle and topic, so
 * "PreArm: Compass not calibrated", "PreArm: Waiting for RC"… from one drone
 * are lines of one "David PI5 · PreArm" card instead of a growing stack.
 */
export function autopilotGroup(m: StatusText, sysid: number | null): { key: string; title: string; line: string } {
  const own = m.from ? m.from.text : m.text;
  const who = m.from && m.text.endsWith(own) ? m.text.slice(0, m.text.length - own.length).replace(/:\s*$/, "") : "";
  const topic = /^([A-Za-z][\w-]*(?: [\w-]+)?):\s+(\S.*)$/s.exec(own);
  const title = [who, topic?.[1]].filter(Boolean).join(" · ");
  return { key: `ap:${sysid ?? "-"}:${(topic?.[1] ?? "").toLowerCase()}`, title, line: topic ? topic[2] : own };
}

let profileTurn = 0;
let profileKey = "";

/**
 * Load the active vehicle's kind, modes and command meanings. Mode numbers
 * mean different things per vehicle type, so the old list is dropped first:
 * nothing (the Modes setup page, mode buttons) can use the previous
 * vehicle's table while the new one loads.
 */
export async function loadProfile() {
  const turn = ++profileTurn;
  useApp.getState().set({ modes: [], profile: null });
  const p = await core.vehicleProfile().catch(() => null);
  if (turn !== profileTurn) return;
  const sysid = useApp.getState().t?.sysid;
  // Another kind of vehicle: parameter replies still on their way are the old one's.
  if (p?.kind && sysid && noteVehicleKind(sysid, `${p.kind.firmware}:${p.kind.class}`)) {
    vehicleSwitches.n++;
    dropParamDraft();
    // ...and the plan written to the old one is not on this one.
    forgetVehicle(sysid);
  }
  useApp.getState().set({ profile: p, modes: p?.kind && p.commands.supported ? p.modes : [] });
}

/** Forget the active vehicle's profile (link closed). */
function clearProfile() {
  profileTurn++;
  profileKey = "";
  useApp.getState().set({ modes: [], profile: null });
}

let started = false;
let isSecondary = false;
let lastUi = 0;

/**
 * Wire the core's telemetry channel and events into the stores. Call once.
 * A `secondary` window (a detached video) only listens: it never connects or
 * looks for video itself.
 */
export async function startBridge(secondary = false) {
  if (started) return;
  started = true;
  isSecondary = secondary;
  // A new session: what each vehicle booted with is learned again (pop-outs share the main window's).
  if (!secondary) {
    resetFrameBoot();
    resetCompassCal();
    resetMspRestart();
  }
  watchCompassReboots();
  watchMspRestarts();
  watchScriptingEnable();
  const app = useApp.getState;
  await subscribeTelemetry((tel) => {
    if (demoMuted()) return;
    const now = performance.now();
    live.t = tel;
    live.at = now;
    // The vehicle on the link became another kind (or its type or ACFLY
    // flavor just became known): reload its modes and command meanings at once.
    const key = `${tel.firmware}/${tel.class}/${tel.mav_type}/${tel.flavor ?? "stock"}`;
    if (key !== profileKey) {
      profileKey = key;
      void loadProfile();
    }
    if (tel.has_position) {
      const last = live.trail[live.trail.length - 1];
      // Balloons drift for hours: a point every ~30 m keeps the whole flight.
      const gap = isHighAlt(tel.mav_type) ? 3e-4 : 2e-6;
      // Also a point on a climb or descent in place, so the 3D trail follows the height, and
      // one right after points without a height (a replay jump), so 3D has a start.
      if (!last || Math.abs(last[0] - tel.lat) + Math.abs(last[1] - tel.lon) > gap || last[2] === undefined || Math.abs(last[2] - tel.alt_msl) > 2) {
        live.trail.push([tel.lat, tel.lon, tel.alt_msl]);
        if (live.trail.length > 5000) live.trail.splice(0, 1000); // trim in chunks so the map rebuilds rarely
      }
    }
    if (now - lastUi > 200) {
      lastUi = now;
      app().set({ t: tel });
    }
  });
  // Watchdog: runs on its own timer, so it still fires when telemetry stops.
  window.setInterval(() => {
    const stale = useApp.getState().connected && isStale(live.t, live.at, performance.now());
    if (stale !== useApp.getState().telemetryStale) useApp.getState().set({ telemetryStale: stale });
  }, 500);
  await onCoreEvent(handleEvent);
  wireDemo();
  await startTrafficBridge(secondary);
  void core.appVersion().then((v) => app().set({ version: v }));
  const info = await core.linkInfo();
  // Unless Demo was pressed before this answer came: its own events have set the state.
  if (!demoStarting() && !app().demo) app().set({ connected: info.connected, linkUrl: info.url, demo: info.demo, vehicleSeen: info.vehicle });
  // Signing must be in place before the first link opens.
  if (!secondary) await applySigning().catch(() => {});
  // Start with what was open last time: the main link, then every drone added next to it.
  if (!secondary && !info.connected && app().settings.autoConnect) void autoDetect({ restore: true });
  // RTP pushed to this computer can be found without a vehicle link.
  if (!secondary) scheduleVideoDetect();
  if (info.connected) {
    app().set({ messages: await core.statusMessages() });
    void core.healthStatus().then(
      (status) => useHealth.setState({ status }),
      () => {},
    );
    void loadProfile();
    // A window opened later missed the earlier paramsLoaded: ask whose they are.
    const turn = vehicleSwitches.n;
    const [ps, owner] = await Promise.all([core.params(), core.paramsOwner().catch(() => null)]);
    if (turn === vehicleSwitches.n) {
      app().set({ params: Object.fromEntries(ps.map((p) => [p.name, p])), paramsOf: owner });
      noteParamsLoaded(owner, app().params);
    }
    void loadParamDefaults();
    void loadParamEdits();
    if (info.demo && info.vehicle) onDemoVehicle();
  }
}

/** Bumped when a link opens. Event handlers that await something check it
 *  afterwards, so a slow answer about the old link can't undo the new one
 *  (connecting while connected sends linkClosed, linkOpened, vehicleFound in
 *  quick succession). */
let linkEpoch = 0;

/**
 * Read a few parameters by name into the page, such as the ones a feature
 * adds once it is switched on: a second or so instead of downloading every
 * parameter again. "ok" when every one of `need` arrived (defaults to all of
 * `names`), "missing" when one didn't (a full refresh may find it), and
 * "stale" when another drone or link took over meanwhile: then nothing
 * should follow up, as it would act on that one.
 */
export async function readNewParams(names: string[], need: string[] = names): Promise<"ok" | "missing" | "stale"> {
  const epoch = linkEpoch;
  const turn = vehicleSwitches.n;
  const ps = await core.readParams(names).catch(() => [] as Awaited<ReturnType<typeof core.readParams>>);
  // Another drone or link by now: these aren't for the pages shown.
  if (epoch !== linkEpoch || turn !== vehicleSwitches.n) return "stale";
  if (ps.length) {
    const s = useApp.getState();
    s.set({ params: { ...s.params, ...Object.fromEntries(ps.map((p) => [p.name, p])) } });
  }
  const got = new Set(ps.map((p) => p.name));
  return need.every((n) => got.has(n)) ? "ok" : "missing";
}

async function handleEvent(e: CoreEvent) {
  const s = useApp.getState();
  switch (e.type) {
    case "linkOpened":
      linkEpoch++;
      dropParamDraft();
      unmuteDemo();
      live.trail = [];
      // A link opened by anything but a demo ends the demo.
      s.set({ reconnecting: null, connected: true, linkUrl: e.url, demo: demoStarting(), vehicleSeen: false, vehicleLost: false, params: {}, paramsOf: null, paramProgress: null, paramDefaults: {}, paramsChanged: {}, paramEdits: {}, messages: [], t: null });
      useHealth.setState({ status: null });
      clearAutopilotTexts();
      // A demo started in another window (its Cmd-K palette) is a demo here too.
      if (!demoStarting())
        void core
          .linkInfo()
          .then((info) => {
            const now = useApp.getState();
            if (info.demo && !now.demo && now.linkUrl === info.url) now.set({ demo: true });
          })
          .catch(() => {});
      break;
    case "linkReconnecting":
      // The cable was pulled: what is plugged in next may be another drone.
      if (fleetLive.vehicles.some((v) => v.active && v.link === e.url)) dropTypedParams();
      // The vehicle, parameters and mission stay; only the transport is reopened.
      if (e.attempt === 1) s.toast("warn", t("link.reconnecting", { url: linkLabel(e.url) }));
      s.set({ reconnecting: { url: e.url, attempt: e.attempt } });
      break;
    case "linkRestored":
      // Another link may still be reopening: only its own restore clears it.
      if (!s.reconnecting || s.reconnecting.url === e.url) s.set({ reconnecting: null });
      s.toast("ok", t("link.restored", { url: linkLabel(e.url) }));
      break;
    case "linkRemoved":
      // A link removed while it was being reopened isn't reconnecting any more.
      if (s.reconnecting?.url === e.url) s.set({ reconnecting: null });
      break;
    case "linkClosed": {
      const epoch = linkEpoch;
      const info = await core.linkInfo();
      // A new link opened meanwhile: its own events have set the state.
      if (epoch !== linkEpoch) break;
      // A download cut off by the closed link never finishes: its count is not the next link's.
      s.set({ reconnecting: null, connected: info.connected, linkUrl: info.url, demo: info.demo, vehicleSeen: false, t: null, ...(info.connected ? {} : { paramProgress: null }) });
      clearProfile();
      forgetVehicles();
      clearLiveVehicle();
      if (e.reason) s.toast("error", t("link.closedReason", { reason: e.reason }));
      break;
    }
    case "vehicleFound": {
      s.set({ vehicleSeen: true, vehicleLost: false });
      endLinkLoss(e.sysid);
      // The same vehicle heard again: the fleet said "link back".
      const backTold = returnTold(e.sysid);
      // Another kind of vehicle behind this id: parameter replies still on
      // their way (paramsLoaded below) are the old one's, so drop them.
      const swapped = noteVehicleKind(e.sysid, `${e.firmware}:${e.class}`);
      if (swapped) {
        vehicleSwitches.n++;
        dropParamDraft();
        // ...the plan written to the old one is not on this one...
        forgetVehicle(e.sysid);
        // ...and the old one's messages and checks aren't the new one's
        // (the core forgets them too).
        s.set({ messages: dropVehicleTexts(s.messages, e.sysid, e.sysid) });
        useHealth.setState({ status: null });
        clearAutopilotTexts();
      }
      void core.healthStatus().then((status) => useHealth.setState({ status }), () => {});
      void loadProfile();
      if (useApp.getState().demo) onDemoVehicle();
      if (swapped || !backTold) s.toast("ok", t("link.vehicleFound", { sysid: e.sysid, firmware: t(`firmware.${e.firmware}`) }));
      if (!isSecondary) scheduleVideoDetect();
      break;
    }
    case "vehicleLost":
      if (e.gone) {
        // Its link was closed (or it was forgotten) on purpose and no other
        // vehicle took over: back to waiting for one, with no lost-link alarm.
        s.set({ vehicleSeen: false, vehicleLost: false, t: null });
        dropParamDraft();
        clearProfile();
        clearLiveVehicle();
        break;
      }
      s.set({ vehicleLost: true });
      if (!lossTold(e.sysid)) s.toast("warn", t("link.vehicleLost"), { sysid: e.sysid, linkLoss: true });
      break;
    case "statusText": {
      const m: StatusText = { severity: e.severity, text: e.text, t_ms: e.t_ms, ...(e.detail ? { detail: e.detail } : {}) };
      noteAutopilotText(e.text);
      s.set({ messages: [...s.messages.slice(-199), m] });
      popAutopilot(m);
      break;
    }
    case "statusTextUpdated": {
      const u = e.message;
      let i = s.messages.length - 1;
      while (i >= 0 && !(s.messages[i].t_ms === u.t_ms && s.messages[i].text === e.old_text)) i--;
      if (i < 0) break;
      const m: StatusText = { severity: u.severity, text: u.text, t_ms: u.t_ms, ...(u.detail ? { detail: u.detail } : {}) };
      carryLogItem(s.messages[i], m);
      noteAutopilotText(u.text);
      s.set({ messages: s.messages.map((x, j) => (j === i ? m : x)) });
      break;
    }
    case "healthChecks": {
      const { type: _type, ...status } = e;
      useHealth.setState({ status });
      break;
    }
    case "paramProgress":
      s.set({ paramProgress: { received: e.received, total: e.total } });
      break;
    case "vehicleRestarted":
      // Not a reboot from here: the battery was changed, or another drone has this id now.
      if (noteRestarted(e.sysid)) dropParamDraft();
      clearCompassCal(e.sysid);
      break;
    case "paramsLoaded": {
      const epoch = linkEpoch;
      const turn = vehicleSwitches.n;
      const ps = await core.params();
      // Another vehicle became active meanwhile: these may be its (partial) list.
      if (epoch !== linkEpoch || turn !== vehicleSwitches.n) break;
      s.set({ paramProgress: null, params: Object.fromEntries(ps.map((p) => [p.name, p])), paramsOf: e.sysid });
      noteParamsLoaded(e.sysid, useApp.getState().params);
      void loadParamDefaults();
      void loadParamEdits();
      // Q_ENABLE decides whether a plane is a QuadPlane (its Land, Takeoff and Q modes).
      void loadProfile();
      break;
    }
    case "paramDefaults":
      void loadParamDefaults();
      break;
    case "paramEdits":
      void loadParamEdits();
      break;
    case "paramChanged": {
      const p = s.params[e.name];
      if (p) {
        const changed = p.value !== e.value ? { ...s.paramsChanged, [e.name]: true as const } : s.paramsChanged;
        s.set({ params: { ...s.params, [e.name]: { ...p, value: e.value } }, paramsChanged: changed });
        // A QuadPlane frame change does nothing until a reboot: say so wherever it was written.
        // Setup and Params show the Reboot offer themselves.
        if (noteParamChanged(s.paramsOf, e.name, p.value, e.value) && !isSecondary && s.view !== "setup" && s.view !== "params") {
          s.toast("warn", t(onlyFrameParams([e.name]) ? "frameReboot.toast" : "frameReboot.toastAny", { name: e.name }));
        }
      }
      if (e.name === "Q_ENABLE") void loadProfile();
      break;
    }
    case "missionProgress":
      s.set({ missionProgress: e.done >= e.total ? null : e });
      break;
    case "trafficAlert":
      if (!isSecondary) s.toast(e.threat === "warning" ? "error" : "warn", alertText(e));
      break;
    case "flightEvent":
      // Launch, apogee and landing are news for the vehicles the flight card is for
      // (balloons and rockets by default), not for every copter or plane that climbs.
      if (!isSecondary && flightToasts(flightEventMavType(e.sysid, s.t))) s.toast(e.event.kind === "landing" ? "ok" : "info", t(`flight.toast.${e.event.kind}`, { alt: fmtAltitude(e.event.at.alt) }));
      break;
  }
}

async function loadParamDefaults() {
  let d: Record<string, number> = await core.paramDefaults().catch(() => ({}));
  // PX4 doesn't send defaults; use the bundled metadata's (loaded on first use).
  if (Object.keys(d).length === 0 && useApp.getState().t?.firmware === "px4") d = await px4Defaults(useApp.getState().params);
  useApp.getState().set({ paramDefaults: d });
}

let editsLoading = false;
let editsStale = false;

/** Read what was changed from here on this drone. Many writes in a row share a read. */
async function loadParamEdits() {
  editsStale = true;
  if (editsLoading) return;
  editsLoading = true;
  try {
    while (editsStale) {
      editsStale = false;
      const epoch = linkEpoch;
      const turn = vehicleSwitches.n;
      const r = await core.paramEdits().catch(() => null);
      // Never one drone's changes on another.
      const of = useApp.getState().paramsOf;
      const same = epoch === linkEpoch && turn === vehicleSwitches.n && (of === null || of === r?.sysid);
      useApp.getState().set({ paramEdits: (same && r?.edits) || {} });
    }
  } finally {
    editsLoading = false;
  }
}

/**
 * Find a vehicle on the usual links and connect; otherwise listen on the last link.
 * `restore` (app start): also reopen the other links that were open last time.
 */
export async function autoDetect(opts: { restore?: boolean } = {}) {
  const s = useApp.getState();
  if (s.searching) return;
  s.set({ searching: true });
  try {
    // Read before connecting: the new link's events overwrite the list.
    const before = opts.restore ? useSavedFleets.getState().lastOpen : [];
    if (opts.restore) holdOpenLinks(true);
    else allowRemoved();
    const last = before[0] || s.settings.lastLink || undefined;
    const r = await core.autoConnect(last);
    // The user pressed Demo or opened a link during the search: that one counts.
    if (r.superseded || demoStarting()) {
      if (opts.restore) holdOpenLinks(false);
      return;
    }
    if (await closeIfRemoved(r.url, true)) {
      if (opts.restore) holdOpenLinks(false);
      return;
    }
    useApp.getState().set({ connected: true, linkUrl: r.url, demo: false });
    if (r.found) rememberLink(r.url);
    useApp.getState().toast(r.found ? "ok" : "info", i18n.t(r.found ? "link.autoFound" : "link.autoListening", { url: linkLabel(r.url) }));
    if (opts.restore) void restoreOtherLinks(r.url, before);
  } catch (e) {
    if (opts.restore) holdOpenLinks(false);
    useApp.getState().toast("error", errorText(e));
  } finally {
    useApp.getState().set({ searching: false });
  }
}

/** Store a link as the last used and at the top of the recent list. */
export function rememberLink(url: string) {
  const s = useApp.getState();
  const recent = [url, ...s.settings.recentLinks.filter((u) => u !== url)].slice(0, 5);
  s.setSettings({ lastLink: url, recentLinks: recent });
}

/** The MAV_TYPE of the vehicle a flight event came from: its fleet entry, else the active vehicle's when it is that one. */
function flightEventMavType(sysid: number, t: { sysid: number; mav_type: number } | null | undefined): number | undefined {
  return fleetLive.vehicles.find((v) => v.sysid === sysid)?.mav_type ?? (t?.sysid === sysid ? t.mav_type : undefined);
}
