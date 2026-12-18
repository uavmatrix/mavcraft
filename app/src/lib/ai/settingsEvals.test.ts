// Real requests to change MavCraft's own settings, played through the whole
// loop with a scripted model. The tools must find the right setting from the
// user's words ("alarms", "notifications", "feet"), give the model every
// option with the label the app shows (so it never has to guess one), change
// everyday settings at once with Undo, and leave anything that decides
// whether warnings are seen or heard to the user's Apply. Nothing may reach
// the vehicle.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../core", async (orig) => {
  const real = await orig<typeof import("../core")>();
  const spy = new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) => (...a: unknown[]) => {
      calls.push(`core.${k}(${JSON.stringify(a)})`);
      return Promise.resolve(null);
    },
  });
  return { ...real, core: spy, inTauri: false };
});

import i18n from "../../i18n";
import { ask, converse, useChat } from "./agent";
import { useAiPrefs } from "./settings";
import { applySetting, settingMark, undoSetting, useSettingMarks } from "./apply";
import { SETTING_DEFS } from "./appSettings";
import { systemPrompt } from "./prompt";
import { readSetting, settingRows, type SettingRow } from "./settingStores";
import { runTool, searchSettings, toolsFor, type AiContext, type Proposal } from "./tools";
import { useAlerts } from "../alerts";
import { useMessagePrefs } from "../messageLog";
import { DEFAULT_SETTINGS, useApp } from "../store";
import { useUiScale } from "../uiScale";
import { useUnits } from "../units";

type SettingProposal = Extract<Proposal, { kind: "setting" }>;

function ctx(over: Partial<AiContext> = {}): AiContext {
  return {
    vehicle: { id: "udp:14550#1:1", name: "Copter 1", sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "LOITER", release: null, board: null },
    params: {},
    defaults: {},
    docs: null,
    messages: [],
    vehicles: [],
    vehicleLinks: {},
    telemetry: null,
    appSettings: settingRows(),
    panels: [],
    settingsIndex: [{ drawer: "alerts", label: "Muted texts" }],
    modes: [],
    plan: null,
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true },
    ...over,
  };
}

/** A scripted Anthropic model: plays its tool rounds, then answers. */
function scripted(rounds: { name: string; input: Record<string, unknown> }[][]) {
  let i = 0;
  const results: unknown[] = [];
  const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
    const msgs = (body as { messages: { role: string; content: unknown }[] }).messages;
    const last = msgs[msgs.length - 1];
    if (Array.isArray(last.content)) for (const c of last.content as { type: string; content: string }[]) if (c.type === "tool_result") results.push(JSON.parse(c.content));
    const round = rounds[i++];
    if (!round) return { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" };
    return { content: round.map((c, n) => ({ type: "tool_use", id: `t${i}_${n}`, name: c.name, input: c.input })), stop_reason: "tool_use" };
  });
  return { send, results };
}

/** As the drawer asks: everyday settings change at once. */
const meta = { language: "en", view: "fly", applySetting };

type Found = { settings: (Omit<SettingRow, "kw"> & { kw?: string })[]; otherSettings: { label: string }[]; howToChange?: string };

/** What the model gets back from find_settings for these words. */
const find = (query: string, c = ctx()) => runTool("find_settings", { query }, c).content as Found;

beforeEach(() => {
  calls.length = 0;
  useMessagePrefs.getState().reset();
  useAlerts.getState().reset();
  useUnits.getState().reset();
  useUiScale.getState().reset();
  useApp.getState().setSettings({ theme: DEFAULT_SETTINGS.theme, mapProvider: "osm", mapType: DEFAULT_SETTINGS.mapType, teleStrip: true, takeoffAlt: 10 });
  useSettingMarks.setState({ marks: [] });
});

describe("eval: 'move alarms to the top of window'", () => {
  const ask = "move alarms to the top of window";

  it("finds the pop-up position, with its value and every option by its label", () => {
    for (const q of [ask, "move alarms to the top if windoe", "alarms top", "alarm position", "notifications position", "where do toasts show", "warnings at the top of the screen"]) {
      expect(find(q).settings[0]?.id, q).toBe("messages.position");
    }
    const row = find(ask).settings[0];
    expect(row).toMatchObject({
      label: "Position",
      where: "Right rail › Messages and alerts › Pop-up messages › Position",
      value: "bottom",
      valueLabel: "Bottom centre",
      change: "now",
    });
    expect(row.options).toEqual([
      { value: "top-left", label: "Top left" },
      { value: "top", label: "Top centre" },
      { value: "top-right", label: "Top right" },
      { value: "bottom-left", label: "Bottom left" },
      { value: "bottom", label: "Bottom centre" },
      { value: "bottom-right", label: "Bottom right" },
    ]);
    // Search words stay in the app, not in what the model reads.
    expect(row.kw).toBeUndefined();
    expect(find(ask).howToChange).toMatch(/change_setting/);
  });

  it("moves them in one go, tells the model it is done, and the card can undo it", async () => {
    const m = scripted([[{ name: "find_settings", input: { query: "alarms top of window" } }], [{ name: "change_setting", input: { id: "messages.position", value: "top", why: "Pop-ups now show at the top." } }]]);
    const r = await converse("anthropic", "m", "", [], ask, () => ctx(), m.send, meta);
    expect(useMessagePrefs.getState().position).toBe("top");
    expect(m.results[1]).toMatchObject({ changed: true, from: "Bottom centre", to: "Top centre", where: "Right rail › Messages and alerts › Pop-up messages › Position" });
    expect((m.results[1] as { note: string }).note).toMatch(/Undo/);
    const p = r.proposals[0] as SettingProposal;
    expect(p).toMatchObject({ kind: "setting", id: "messages.position", label: "Position", fromLabel: "Bottom centre", toLabel: "Top centre", applied: true, change: "now", drawer: "alerts" });
    expect(settingMark(useSettingMarks.getState().marks, p)).toBe("applied");

    // Undo puts it back.
    expect(undoSetting(p)).toBe("ok");
    expect(useMessagePrefs.getState().position).toBe("bottom");
    expect(settingMark(useSettingMarks.getState().marks, p)).toBe("undone");
    expect(calls).toEqual([]);
  });

  it("the prompt maps alarms to pop-ups and forbids guessing option names", () => {
    const p = systemPrompt();
    expect(p).toMatch(/alarms, alerts, warnings, errors, notifications, toasts or pop-ups on screen are MavCraft's pop-up messages/);
    expect(p).toMatch(/Never write that you can't tell what an option is called/);
    expect(p).toMatch(/call change_setting/);
    expect(p).toMatch(/never hand the user steps for something you could do yourself/);
  });
});

describe("eval: other everyday settings change at once", () => {
  const cases: { ask: string; query: string; id: string; value: unknown; check: () => unknown; want: unknown; toLabel: string }[] = [
    { ask: "make the warning text bigger", query: "warning text bigger", id: "messages.textSize", value: "l", check: () => useMessagePrefs.getState().textSize, want: "l", toLabel: "L" },
    { ask: "keep errors on screen until I close them", query: "errors stay until closed", id: "messages.critSec", value: 0, check: () => useMessagePrefs.getState().critSec, want: 0, toLabel: "Until closed" },
    { ask: "show altitude in feet", query: "altitude feet units", id: "units.alt", value: "ft", check: () => useUnits.getState().alt, want: "ft", toLabel: "ft" },
    { ask: "speeds in knots please", query: "speed knots", id: "units.speed", value: "kn", check: () => useUnits.getState().speed, want: "kn", toLabel: "kn" },
    { ask: "use the light theme", query: "light theme", id: "app.theme", value: "light", check: () => useApp.getState().settings.theme, want: "light", toLabel: "Light" },
    { ask: "make the whole interface bigger", query: "interface bigger", id: "display.scale", value: 1.25, check: () => useUiScale.getState().scale, want: 1.25, toLabel: "125 %" },
    { ask: "hide the telemetry strip", query: "hide telemetry strip", id: "map.teleStrip", value: false, check: () => useApp.getState().settings.teleStrip, want: false, toLabel: "Off" },
    { ask: "take off to 20 m when I press Takeoff", query: "takeoff altitude", id: "vehicle.takeoffAlt", value: 20, check: () => useApp.getState().settings.takeoffAlt, want: 20, toLabel: "20 m" },
  ];

  for (const c of cases) {
    it(`'${c.ask}'`, async () => {
      expect(
        find(c.query)
          .settings.slice(0, 3)
          .map((r) => r.id),
        c.query,
      ).toContain(c.id);
      const m = scripted([[{ name: "find_settings", input: { query: c.query } }], [{ name: "change_setting", input: { id: c.id, value: c.value, why: "As asked." } }]]);
      const r = await converse("anthropic", "m", "", [], c.ask, () => ctx(), m.send, meta);
      expect(c.check()).toBe(c.want);
      expect(m.results[1]).toMatchObject({ changed: true, to: c.toLabel });
      expect(r.proposals[0]).toMatchObject({ kind: "setting", id: c.id, applied: true });
      expect(calls).toEqual([]);
    });
  }

  it("switches the language", async () => {
    const before = i18n.language;
    const row = find("change language to german").settings[0];
    expect(row.id).toBe("app.language");
    expect(row.options).toContainEqual({ value: "de", label: "Deutsch (German)" });
    const m = scripted([[{ name: "change_setting", input: { id: "app.language", value: "Deutsch (German)", why: "" } }]]);
    await converse("anthropic", "m", "", [], "change language to german", () => ctx(), m.send, meta);
    expect(i18n.language).toBe("de");
    await i18n.changeLanguage(before);
  });

  it("says when it is already set, and changes nothing", async () => {
    const m = scripted([[{ name: "change_setting", input: { id: "messages.position", value: "bottom", why: "" } }]]);
    const r = await converse("anthropic", "m", "", [], "put alarms at the bottom", () => ctx(), m.send, meta);
    expect(m.results[0]).toMatchObject({ unchanged: true });
    expect(r.proposals).toEqual([]);
  });

  it("refuses an option that doesn't exist and lists the real ones", () => {
    const e = runTool("change_setting", { id: "messages.position", value: "middle", why: "" }, ctx());
    expect(e.isError).toBe(true);
    expect((e.content as { error: string }).error).toMatch(/"top" \(Top centre\)/);
  });
});

describe("eval: settings that decide whether warnings are seen or heard wait for Apply", () => {
  const cases: { ask: string; query: string; id: string; value: unknown; read: () => unknown }[] = [
    { ask: "turn off the voice alarms", query: "voice alarms off", id: "alerts.speech", value: false, read: () => useAlerts.getState().speech },
    { ask: "warn me at 25% battery", query: "battery low warning percent", id: "alerts.battLowPct", value: 25, read: () => useAlerts.getState().battLowPct },
    { ask: "only pop up critical messages", query: "pop up only critical", id: "messages.popupFrom", value: "critical", read: () => useMessagePrefs.getState().popupFrom },
    { ask: "stop the beeping", query: "beep tone", id: "alerts.beep", value: false, read: () => useAlerts.getState().beep },
  ];
  for (const c of cases) {
    it(`'${c.ask}'`, async () => {
      expect(
        find(c.query)
          .settings.slice(0, 3)
          .map((r) => r.id),
        c.query,
      ).toContain(c.id);
      const before = c.read();
      const m = scripted([[{ name: "change_setting", input: { id: c.id, value: c.value, why: "" } }]]);
      const r = await converse("anthropic", "m", "", [], c.ask, () => ctx(), m.send, meta);
      // Not changed by the model: the card waits.
      expect(c.read()).toBe(before);
      expect(m.results[0]).toMatchObject({ shown: true, waitsForApply: true });
      const p = r.proposals[0] as SettingProposal;
      expect(p).toMatchObject({ change: "apply" });
      expect(p.applied).toBeUndefined();
      // The user's Apply changes it; Undo puts it back.
      expect(applySetting(p)).toBe(true);
      expect(c.read()).toBe(c.value);
      expect(undoSetting(p)).toBe("ok");
      expect(c.read()).toBe(before);
      expect(calls).toEqual([]);
    });
  }
});

describe("eval: 'switch to the satellite map'", () => {
  it("offers only the types the provider has, and providers that have satellite", async () => {
    const f = find("satellite map");
    const type = f.settings.find((r) => r.id === "map.type")!;
    const provider = f.settings.find((r) => r.id === "map.provider")!;
    // OpenStreetMap has only Street: Satellite would silently fall back, so it isn't offered.
    expect(type.options?.map((o) => o.value)).toEqual(["street"]);
    expect(runTool("change_setting", { id: "map.type", value: "satellite", why: "" }, ctx()).isError).toBe(true);
    // Providers that need a key the user hasn't saved aren't offered either.
    expect(provider.options?.map((o) => o.value)).not.toContain("esri");
    expect(provider.options).toContainEqual({ value: "usgs", label: expect.stringMatching(/^USGS National Map \(.*Satellite/) });
    const m = scripted([[{ name: "change_setting", input: { id: "map.provider", value: "usgs", why: "" } }], [{ name: "change_setting", input: { id: "map.type", value: "Satellite", why: "" } }]]);
    const r = await converse("anthropic", "m", "", [], "switch to the satellite map", () => ctx({ appSettings: settingRows() }), m.send, meta);
    expect(useApp.getState().settings).toMatchObject({ mapProvider: "usgs", mapType: "satellite" });
    expect(r.proposals.map((p) => (p as SettingProposal).toLabel)).toEqual([expect.stringMatching(/^USGS/), "Satellite"]);
  });
});

describe("change_setting", () => {
  it("never offers the on-screen joystick's show or throttle spring (they change what it sends while in control)", () => {
    const keys = SETTING_DEFS.map((d) => d.key);
    expect(keys).not.toContain("virtualSticks");
    expect(keys).not.toContain("virtualThrottleCentre");
  });

  it("takes whole numbers with only the setting's own unit", () => {
    for (const bad of ["banana", null, true, "1e2", "20 ft", "", "--5"]) expect(runTool("change_setting", { id: "alerts.battLowPct", value: bad, why: "" }, ctx()).isError, String(bad)).toBe(true);
    expect(runTool("change_setting", { id: "alerts.battLowPct", value: "25 %", why: "" }, ctx()).proposal).toMatchObject({ to: 25 });
    expect(runTool("change_setting", { id: "alerts.battLowV", value: "21,5 V", why: "" }, ctx()).proposal).toMatchObject({ to: 21.5 });
  });

  it("takes on/off by its label in the user's language", () => {
    const row = { ...settingRows().find((r) => r.id === "map.dark")!, options: [{ value: true, label: "Ein" }, { value: false, label: "Aus" }] };
    expect(runTool("change_setting", { id: "map.dark", value: "Ein", why: "" }, ctx({ appSettings: [row] })).proposal).toMatchObject({ to: true, toLabel: "Ein" });
  });

  it("keeps the full Chinese language codes", async () => {
    const before = i18n.language;
    const row = settingRows().find((r) => r.id === "app.language")!;
    expect(row.options?.map((o) => o.value)).toEqual(expect.arrayContaining(["zh-Hans", "zh-Hant"]));
    await i18n.changeLanguage("zh-Hant");
    expect(readSetting("app.language")).toBe("zh-Hant");
    await i18n.changeLanguage(before);
  });

  it("Undo goes back to the value Apply replaced, even if it changed after the card was made", () => {
    const p = runTool("change_setting", { id: "alerts.battLowPct", value: 25, why: "" }, ctx()).proposal as SettingProposal;
    expect(p.from).toBe(30);
    useAlerts.getState().set({ battLowPct: 35 });
    applySetting(p);
    expect(p).toMatchObject({ from: 35, fromLabel: "35 %" });
    undoSetting(p);
    expect(useAlerts.getState().battLowPct).toBe(35);
  });

  it("keeps the card of a setting it changed when the answer then fails", async () => {
    useChat.setState({ items: [], turns: [], busy: false, with: null });
    useAiPrefs.getState().set({ enabled: true });
    let n = 0;
    const send = vi.fn(async () => {
      if (n++ === 0) return { content: [{ type: "tool_use", id: "t1", name: "change_setting", input: { id: "messages.position", value: "top", why: "" } }], stop_reason: "tool_use" };
      throw { code: "offline" };
    });
    await ask("move alarms to the top", send);
    expect(useMessagePrefs.getState().position).toBe("top");
    const last = useChat.getState().items.at(-1)!;
    expect(last.error?.key).toBe("ai.err.offline");
    expect(last.proposals).toMatchObject([{ kind: "setting", id: "messages.position", applied: true }]);
  });

  it("Undo leaves a setting the user changed again since", () => {
    const p = runTool("change_setting", { id: "messages.position", value: "top", why: "" }, ctx()).proposal as SettingProposal;
    applySetting(p);
    useMessagePrefs.getState().set({ position: "top-right" });
    expect(undoSetting(p)).toBe("changed");
    expect(useMessagePrefs.getState().position).toBe("top-right");
  });

  it("is not offered without the settings share, and nothing is listed", () => {
    const share = { params: true, settings: false, messages: true, telemetry: false, mission: true, logs: true };
    expect(toolsFor(share).map((t) => t.name)).not.toContain("change_setting");
    expect(runTool("change_setting", { id: "app.theme", value: "light", why: "" }, ctx({ share, appSettings: [] })).isError).toBe(true);
    expect(find("alarms", ctx({ share, appSettings: [] })).settings).toMatch(/not shared/);
  });

  it("lists settings it can't change for show_setting instead", () => {
    const f = find("muted texts");
    expect(f.otherSettings).toContainEqual({ label: "Muted texts", drawer: "alerts" });
  });
});

describe("the settings list", () => {
  it("every setting has an English label, a readable value and a unique id", () => {
    const rows = settingRows();
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    for (const d of SETTING_DEFS) {
      expect(i18n.exists(d.label, { lng: "en" }), d.label).toBe(true);
      if (d.section) expect(i18n.exists(d.section, { lng: "en" }), d.section).toBe(true);
      for (const o of d.options ?? []) if (!o.l.startsWith("=")) expect(i18n.exists(o.l, { lng: "en" }), o.l).toBe(true);
      expect(readSetting(d.id), d.id).not.toBeNull();
      expect(d.drawer || d.where, d.id).toBeTruthy();
    }
    // The current value is one of the options.
    for (const r of rows) if (r.options) expect(r.options.map((o) => o.value), r.id).toContain(r.value);
  });

  it("search finds nothing for unrelated words", () => {
    expect(searchSettings("zzzz qqqq", settingRows(), 8)).toEqual([]);
  });
});
