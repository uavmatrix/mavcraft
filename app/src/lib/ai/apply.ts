// What the buttons on an assistant card do. Each runs only from the user's
// click. A parameter is staged in the Params page as an unsaved edit; the
// page's own Write button is the only thing that sends it to the vehicle.
// A MavCraft setting changes this computer's settings, never the vehicle.
import { openPluginPage } from "../pluginNav";
import { currentCal } from "../calCancel";
import { SETTINGS_INDEX, revealSetting } from "../settingsIndex";
import { SETTING_DEFS } from "./appSettings";
import { useAiTab } from "./settings";
import { useWizardUi } from "../setupWizard";
import { leaveLibraryMission } from "../missionLibrary";
import { useApp } from "../store";
import { useTools } from "../tools";
import { currentVehicle, useSurvey, useSurveyPrefs } from "../surveyState";
import { SURVEY_DEFAULTS, type SurveySettings } from "../survey";
import { useGeo } from "../geofence";
import { create } from "zustand";
import { missionKey } from "./missionPlan";
import { vehicleKey } from "./context";
import { stageParam } from "./stage";
import { readSetting, valueText, writeSetting } from "./settingStores";
import type { Proposal } from "./tools";
import { usePanelRequest } from "../panelRequest";
import { newButtonId } from "../actionButtons";

/** Stage parameter proposals in the Params page and open it on them. */
export function stageInParams(ps: Proposal[]): boolean {
  // Only suggestions checked against the vehicle shown now.
  const here = vehicleKey();
  const params = ps.filter((p): p is Extract<Proposal, { kind: "param" }> => p.kind === "param" && p.vehicle === here);
  if (!params.length) return false;
  for (const p of params) stageParam(p.name, p.to, p.vehicle);
  const s = useApp.getState();
  const filter = params.length === 1 ? params[0].name : commonPrefix(params.map((p) => p.name));
  // An unpinned assistant drawer would cover the page's Write button.
  s.set({ view: "params", paramFilter: filter, ...(s.drawerPinned ? {} : { drawer: null }) });
  return true;
}

type SettingProposal = Extract<Proposal, { kind: "setting" }>;

/** What happened to each setting card: applied (Undo offered) or undone. */
export const useSettingMarks = create<{ marks: { p: Proposal; state: "applied" | "undone" }[] }>(() => ({ marks: [] }));

export function settingMark(marks: { p: Proposal; state: "applied" | "undone" }[], p: Proposal): "applied" | "undone" | null {
  for (let i = marks.length - 1; i >= 0; i--) if (marks[i].p === p) return marks[i].state;
  return null;
}

const mark = (p: Proposal, state: "applied" | "undone") => useSettingMarks.setState((m) => ({ marks: [...m.marks.filter((x) => x.p !== p), { p, state }] }));

/**
 * Change one of MavCraft's own settings (this computer only): as the answer
 * arrives for everyday settings, or from the card's Apply button. False when
 * the value didn't take.
 */
export function applySetting(p: SettingProposal): boolean {
  // Undo goes back to what this replaced, even if it changed since the card was made.
  const before = readSetting(p.id);
  if (!writeSetting(p.id, p.to)) return false;
  p.from = before;
  p.fromLabel = valueText(p.id, before);
  mark(p, "applied");
  return true;
}

/**
 * Put a setting back as it was before the card changed it. "changed" when
 * it has been changed again since (the user's newer choice wins).
 */
export function undoSetting(p: SettingProposal): "ok" | "changed" {
  if (readSetting(p.id) !== p.to) return "changed";
  if (p.from !== null) writeSetting(p.id, p.from);
  mark(p, "undone");
  return "ok";
}

/** Open the drawer a changed setting lives in and point at it. */
export function showSettingRow(p: SettingProposal) {
  if (!p.drawer) return;
  useApp.getState().showDrawer(p.drawer);
  const row = SETTING_DEFS.find((d) => d.id === p.id)?.label;
  revealSetting(p.label, SETTINGS_INDEX.find((e) => e.key === row)?.fold);
}

/** Open the drawer where a setting lives and point at it. */
export function openSetting(p: Extract<Proposal, { kind: "open" }>) {
  // A built-in plugin's setting lives on that plugin's page.
  if (p.plugin) return void openPluginPage(p.plugin, p.label);
  if (p.drawer === "assistant") useAiTab.setState({ tab: "settings" });
  useApp.getState().showDrawer(p.drawer);
  revealSetting(p.label, p.fold);
}

/**
 * Open a page or drawer the assistant pointed to. False when a calibration
 * is running on a Setup page: leaving would take away its Cancel button.
 */
export function openPage(p: Extract<Proposal, { kind: "page" }>): boolean {
  const s = useApp.getState();
  const t = p.target;
  if ("drawer" in t) {
    s.showDrawer(t.drawer);
    return true;
  }
  if (s.view === "setup" && !(t.view === "setup" && "page" in t && t.page === s.setupPage) && currentCal()) return false;
  if (t.view === "setup") {
    useWizardUi.setState({ on: false, review: false });
    s.set({ view: "setup", ...("page" in t ? { setupPage: t.page } : {}) });
  } else if (t.view === "tools") {
    if ("page" in t) useTools.getState().set({ page: t.page });
    s.set({ view: "tools" });
  } else s.set({ view: t.view });
  s.closeUnpinnedDrawers();
  return true;
}

/** Mission drafts already put into the Plan view (a card shows "In Plan" again after the drawer reopens). */
export const useApplied = create<{ done: Proposal[] }>(() => ({ done: [] }));

export type PutResult = "ok" | "done" | "stale" | "otherVehicle";

/**
 * Put a drafted mission into the Plan view as unsaved edits and show it,
 * exactly as drafted, checked and shown on the card. The Plan view's own
 * Write button is the only way it reaches the vehicle. Refused when the plan
 * or the vehicle changed since the draft (the card says to ask again), and
 * done only once. A survey stays editable in the survey panel (drag the
 * corners, then Update).
 */
export function putInPlan(p: Extract<Proposal, { kind: "mission" }>): PutResult {
  if (useApplied.getState().done.includes(p)) return "done";
  const s = useApp.getState();
  if ((vehicleKey() ?? null) !== p.vehicle) return "otherVehicle";
  // Planned with no vehicle connected: for the kind picked in the survey card, which can have changed too.
  if (p.vehicle === null && JSON.stringify(currentVehicle().v) !== JSON.stringify(p.draft.for)) return "otherVehicle";
  if (missionKey(s.mission) !== p.draft.base) return "stale";
  const d = p.draft;
  useGeo.getState().set({ layer: "mission" });
  // Before the first change: undo takes the survey and the mission back together.
  if (d.replace) leaveLibraryMission();
  if (d.survey) {
    // Every setting it was planned with, not only the ones the assistant picks: following the ground or a
    // battery split left on in the card would describe another survey than the rows in the plan.
    const planned = d.survey.settings;
    useSurveyPrefs.getState().set(Object.fromEntries(Object.keys(SURVEY_DEFAULTS).map((k) => [k, planned[k as keyof SurveySettings]])));
    useSurvey.getState().set({ shape: d.survey.shape, block: d.survey.block });
  }
  s.set({ mission: d.items.map((it) => ({ ...it })), missionDirty: true, selectedWp: null });
  useApplied.setState((a) => ({ done: [...a.done, p] }));
  if (s.view !== "plan" && !currentCal()) s.set({ view: "plan" });
  useApp.getState().closeUnpinnedDrawers();
  return "ok";
}

export type AddResult = "ok" | "otherVehicle" | "phone" | "calRunning" | "busy";

/**
 * Put a prepared Control panel button on the Fly view: into the panel named
 * on the card, or a new one, with the button's editor open so the user sees
 * what it sends. It is only a button: nothing is sent until the user presses
 * it, with its confirmation (guard() in buttonSend). The card shows it added
 * only once the Fly view has made it (usePanelRequest.added). Refused for
 * another vehicle than the one it was checked against, on a phone (no
 * gadgets), while a calibration holds the view, or while another button is
 * still on its way.
 */
export function addToFly(p: Extract<Proposal, { kind: "button" }>, phone = false): AddResult {
  if (p.vehicle !== null && (vehicleKey() ?? null) !== p.vehicle) return "otherVehicle";
  if (phone) return "phone";
  if (currentCal()) return "calRunning";
  if (usePanelRequest.getState().request) return "busy";
  const s = useApp.getState();
  usePanelRequest.setState({ request: { button: { ...p.button, id: newButtonId() }, into: p.into?.id, title: p.title, token: p } });
  if (s.view !== "fly") s.set({ view: "fly" });
  s.closeUnpinnedDrawers();
  return "ok";
}

export function commonPrefix(names: string[]): string {
  let pre = names[0] ?? "";
  for (const n of names) while (!n.startsWith(pre)) pre = pre.slice(0, -1);
  return pre.replace(/_+$/, "");
}
