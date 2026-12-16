/**
 * Writes for values redrawn every animation frame (gadgets, the HUD's DOM
 * parts): the DOM is touched only when the value really changes. Writing the
 * same text or style again still invalidates layout and paint in the web view,
 * so a value that sits still cost a relayout 60 times a second.
 */

const last = new WeakMap<object, Map<string, string>>();

function changed(el: object, key: string, v: string): boolean {
  let m = last.get(el);
  if (!m) last.set(el, (m = new Map()));
  if (m.get(key) === v) return false;
  m.set(key, v);
  return true;
}

/** `el.textContent = text`, when it differs from the last text written. */
export function setText(el: { textContent: string | null }, text: string) {
  if (changed(el, "#text", text)) el.textContent = text;
}

/** `el.style[prop] = value`, when it differs from the last value written. */
export function setStyle(el: { style: CSSStyleDeclaration }, prop: "color" | "fill" | "stroke" | "width" | "background", value: string) {
  if (changed(el, prop, value)) el.style[prop] = value;
}

/** `el.setAttribute(name, value)`, when it differs from the last value written. */
export function setAttr(el: { setAttribute(name: string, value: string): void }, name: string, value: string) {
  if (changed(el, `@${name}`, value)) el.setAttribute(name, value);
}
