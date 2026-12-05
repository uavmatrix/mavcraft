// Control panel templates: a panel's buttons, title, columns and size saved
// under a name, to add again from the + Gadget menu. They live in settings
// (localStorage `mavcraft.settings`), so they survive a restart. Buttons keep the
// vehicle kind they were set up for: on another kind they still ask to be
// remapped (lib/actionButtons.ts).
import i18n from "../i18n";
import { core } from "./core";
import { useApp, type GadgetCfg } from "./store";
import { cleanButton, newButtonId, type ActionButton } from "./actionButtons";

export interface PanelTemplate {
  id: string;
  name: string;
  title?: string;
  cols?: number;
  w: number;
  h: number;
  buttons: ActionButton[];
  /** Last change, ms since 1970 (newest first in the list). */
  at?: number;
}

const newId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Number for the next default name ("Control panel 3"). */
function nextNumber(list: PanelTemplate[], base: string): number {
  let n = 1;
  for (const t of list) {
    const m = t.name.startsWith(base) ? /^\s*(\d+)$/.exec(t.name.slice(base.length)) : null;
    if (m) n = Math.max(n, Number(m[1]) + 1);
  }
  return n;
}

/**
 * Every control panel is kept as a template automatically. Each panel gadget
 * carries its template id; a panel without one (new, duplicated, or sharing
 * an id with another panel) gets a new template with a default name. The
 * template follows the panel's buttons, title, columns and size; its name is
 * the user's (rename). Returns null when nothing changed, so callers can skip
 * the write (and the loop it would start).
 */
export function syncTemplates(gadgets: GadgetCfg[], list: PanelTemplate[], base: string, now = Date.now()): { gadgets: GadgetCfg[]; templates: PanelTemplate[] } | null {
  let templates = list;
  let changed = false;
  const seen = new Set<string>();
  const out = gadgets.map((g) => {
    if (g.kind !== "buttons") return g;
    let id = g.template && !seen.has(g.template) ? g.template : undefined;
    let t = id ? templates.find((x) => x.id === id) : undefined;
    if (!t) {
      // A panel whose template was deleted while it was closed in a cockpit, or a brand new one.
      id = newId();
      t = { id, name: g.title?.trim() || `${base} ${nextNumber(templates, base)}`, w: g.w, h: g.h, buttons: [], at: now };
      templates = [...templates, t];
    }
    seen.add(id!);
    const want: PanelTemplate = {
      id: id!,
      name: t.name,
      ...(g.title ? { title: g.title } : {}),
      ...(g.cols ? { cols: g.cols } : {}),
      w: g.w,
      h: g.h,
      buttons: g.buttons ?? [],
      at: t.at,
    };
    if (JSON.stringify({ ...want, at: 0 }) !== JSON.stringify({ ...t, at: 0 })) {
      templates = templates.map((x) => (x.id === id ? { ...want, at: now } : x));
      changed = true;
    }
    if (g.template !== id) {
      changed = true;
      return { ...g, template: id };
    }
    return g;
  });
  if (!changed && templates === list) return null;
  return { gadgets: out, templates };
}

/** Templates, last changed first, each with whether a panel of it is open now. */
export function templateList(list: PanelTemplate[], gadgets: GadgetCfg[]): (PanelTemplate & { open: boolean })[] {
  const open = new Set(gadgets.flatMap((g) => (g.kind === "buttons" && g.template ? [g.template] : [])));
  return [...list].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map((t) => ({ ...t, open: open.has(t.id) }));
}

/** A gadget's fields to reopen a template: fresh button ids, still linked to the template. */
export function panelFrom(t: PanelTemplate): Partial<GadgetCfg> {
  return {
    buttons: t.buttons.map((b, i) => ({ ...b, id: `${newButtonId()}${i}` })),
    title: t.title,
    cols: t.cols,
    w: t.w,
    h: t.h,
    template: t.id,
  };
}

/** A template from a file, or null when it isn't one. Every button is checked; unknown ones are dropped. */
export function parseTemplate(text: string): PanelTemplate | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  if (!d || d.type !== "controlPanel" || !Array.isArray(d.buttons)) return null;
  const buttons = d.buttons.flatMap((x, i) => cleanButton(x, `${newButtonId()}${i}`) ?? []);
  const num = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === "number" && v >= lo && v <= hi ? Math.round(v) : dflt);
  const cols = num(d.cols, 1, 8, 0);
  return {
    id: newId(),
    at: Date.now(),
    name: typeof d.name === "string" && d.name.trim() ? d.name.trim().slice(0, 60) : i18n.t("gadget.btn.panel"),
    ...(typeof d.title === "string" && d.title.trim() ? { title: d.title.trim().slice(0, 40) } : {}),
    ...(cols ? { cols } : {}),
    w: num(d.w, 90, 2000, 340),
    h: num(d.h, 52, 2000, 124),
    buttons,
  };
}

export function templateFile(t: PanelTemplate): string {
  return JSON.stringify({ type: "controlPanel", version: 1, name: t.name, title: t.title, cols: t.cols, w: t.w, h: t.h, buttons: t.buttons.map(({ id: _id, ...b }) => b) }, null, 2);
}

// ------------------------------------------------------------ store actions

/** Main window: keep a template for every control panel, as panels change. */
export function startTemplateSync() {
  const run = () => {
    const s = useApp.getState();
    const r = syncTemplates(s.settings.gadgets, s.settings.panelTemplates, i18n.t("gadget.btn.panel"));
    if (r) s.setSettings({ gadgets: r.gadgets, panelTemplates: r.templates });
  };
  run();
  let last = useApp.getState().settings.gadgets;
  useApp.subscribe((s) => {
    if (s.settings.gadgets === last) return;
    last = s.settings.gadgets;
    // After the change that triggered it has settled.
    queueMicrotask(run);
  });
}

export function renameTemplate(id: string, name: string) {
  const s = useApp.getState();
  const clean = name.trim();
  if (!clean) return;
  s.setSettings({ panelTemplates: s.settings.panelTemplates.map((t) => (t.id === id ? { ...t, name: clean.slice(0, 60) } : t)) });
}

/** Delete a template. One with a panel open stays: close the panel first. */
export function deleteTemplate(id: string) {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "buttons" && g.template === id)) return;
  s.setSettings({ panelTemplates: s.settings.panelTemplates.filter((t) => t.id !== id) });
}

export async function exportTemplate(id: string) {
  const t = useApp.getState().settings.panelTemplates.find((x) => x.id === id);
  if (!t) return;
  await core.jsonSave(`${t.name.replace(/[^\w.-]+/g, "_") || "control-panel"}.json`, templateFile(t));
}

/** Read a template file; returns its name, or throws on a file that isn't one. */
export async function importTemplate(): Promise<string | null> {
  const text = await core.jsonOpen();
  if (!text) return null;
  const t = parseTemplate(text);
  if (!t) throw new Error(i18n.t("gadget.btn.tpl.notTemplate"));
  const s = useApp.getState();
  s.setSettings({ panelTemplates: [...s.settings.panelTemplates, t] });
  return t.name;
}
