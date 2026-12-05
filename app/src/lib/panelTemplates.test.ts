import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { GadgetCfg } from "./store";
import { panelFrom, parseTemplate, syncTemplates, templateFile, templateList, type PanelTemplate } from "./panelTemplates";

const panel = (id: string, more: Partial<GadgetCfg> = {}): GadgetCfg => ({
  id,
  kind: "buttons",
  field: "",
  x: 0,
  y: 0,
  w: 340,
  h: 124,
  buttons: [{ id: "a", action: { type: "rtl" } }],
  ...more,
});
const dial: GadgetCfg = { id: "d", kind: "dial", field: "airspeed", x: 0, y: 0, w: 190, h: 190 };

describe("syncTemplates: every control panel is kept automatically", () => {
  it("gives a new panel a template with a numbered default name", () => {
    const r = syncTemplates([dial, panel("p1"), panel("p2")], [], "Control panel", 5)!;
    expect(r.templates.map((t) => t.name)).toEqual(["Control panel 1", "Control panel 2"]);
    expect(r.gadgets[1].template).toBe(r.templates[0].id);
    expect(r.gadgets[2].template).toBe(r.templates[1].id);
    expect(r.gadgets[0]).toBe(dial);
    expect(r.templates[0]).toMatchObject({ w: 340, h: 124, buttons: [{ id: "a", action: { type: "rtl" } }], at: 5 });
  });

  it("names a panel with a title after it", () => {
    const r = syncTemplates([panel("p1", { title: "Payload" })], [], "Control panel")!;
    expect(r.templates[0]).toMatchObject({ name: "Payload", title: "Payload" });
  });

  it("follows the panel as it changes, keeping the user's name", () => {
    const first = syncTemplates([panel("p1")], [], "Control panel", 1)!;
    const renamed = first.templates.map((t) => ({ ...t, name: "Survey" }));
    const edited = { ...first.gadgets[0], buttons: [...first.gadgets[0].buttons!, { id: "b", action: { type: "land" as const } }], cols: 2 };
    const r = syncTemplates([edited], renamed, "Control panel", 2)!;
    expect(r.templates).toHaveLength(1);
    expect(r.templates[0]).toMatchObject({ name: "Survey", cols: 2, at: 2 });
    expect(r.templates[0].buttons.map((b) => b.action.type)).toEqual(["rtl", "land"]);
  });

  it("returns null when nothing changed, so it never loops", () => {
    const first = syncTemplates([panel("p1")], [], "Control panel")!;
    expect(syncTemplates(first.gadgets, first.templates, "Control panel")).toBeNull();
    expect(syncTemplates([dial], [], "Control panel")).toBeNull();
  });

  it("keeps a template after its panel is closed", () => {
    const first = syncTemplates([panel("p1")], [], "Control panel")!;
    expect(syncTemplates([dial], first.templates, "Control panel")).toBeNull();
    expect(templateList(first.templates, [dial])[0].open).toBe(false);
    expect(templateList(first.templates, first.gadgets)[0].open).toBe(true);
  });

  it("splits two panels that share a template (a copy, or a cockpit opened twice)", () => {
    const first = syncTemplates([panel("p1")], [], "Control panel")!;
    const twin = { ...first.gadgets[0], id: "p2" };
    const r = syncTemplates([first.gadgets[0], twin], first.templates, "Control panel")!;
    expect(r.templates).toHaveLength(2);
    expect(r.gadgets[0].template).not.toBe(r.gadgets[1].template);
    expect(r.templates[1].name).toBe("Control panel 2");
  });

  it("makes a new template for a panel whose template was deleted", () => {
    const r = syncTemplates([panel("p1", { template: "gone" })], [], "Control panel")!;
    expect(r.templates).toHaveLength(1);
    expect(r.gadgets[0].template).toBe(r.templates[0].id);
  });
});

describe("reopening and files", () => {
  const tpl: PanelTemplate = {
    id: "t1",
    name: "Survey",
    title: "Survey",
    cols: 2,
    w: 300,
    h: 120,
    at: 1,
    buttons: [
      { id: "a", action: { type: "rtl" } },
      { id: "b", action: { type: "mode", mode: "LOITER" }, for: "ardupilot/copter", color: "info" },
    ],
  };

  it("reopens a template linked to it, with fresh button ids and its vehicle kinds", () => {
    const g = panelFrom(tpl);
    expect(g).toMatchObject({ template: "t1", title: "Survey", cols: 2, w: 300, h: 120 });
    expect(g.buttons!.map((b) => b.id)).not.toContain("a");
    // A mode button set up on a copter still asks to be remapped on anything else.
    expect(g.buttons![1]).toMatchObject({ action: { type: "mode", mode: "LOITER" }, for: "ardupilot/copter" });
  });

  it("round-trips through a file", () => {
    const back = parseTemplate(templateFile(tpl))!;
    expect(back).toMatchObject({ name: "Survey", title: "Survey", cols: 2, w: 300, h: 120 });
    expect(back.id).not.toBe("t1");
    expect(back.buttons.map((b) => b.action)).toEqual(tpl.buttons.map((b) => b.action));
    expect(back.buttons[1].for).toBe("ardupilot/copter");
  });

  it("refuses other files and drops unknown buttons", () => {
    expect(parseTemplate("not json")).toBeNull();
    expect(parseTemplate(JSON.stringify({ type: "cockpit", gadgets: [] }))).toBeNull();
    const t = parseTemplate(JSON.stringify({ type: "controlPanel", name: "X", w: 99999, buttons: [{ action: { type: "rtl" } }, { action: { type: "selfDestruct" } }] }))!;
    expect(t.buttons).toHaveLength(1);
    expect(t.w).toBe(340);
  });
});
