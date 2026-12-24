import { describe, expect, it } from "vitest";
import branding from "../branding.json";
import { helpLinks, SHORTCUT_GROUPS, SHORTCUTS } from "./help";

describe("help page", () => {
  it("lists every shortcut once", () => {
    const keys = SHORTCUTS.map((s) => s.label);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("app.keys.hud");
  });

  it("puts every shortcut in a dialog group", () => {
    for (const k of SHORTCUTS) expect(SHORTCUT_GROUPS).toContain(k.group);
    expect(SHORTCUTS.map((k) => k.keys)).toContain("?");
  });

  it("hides links that are empty in branding.toml", () => {
    expect(branding.links.forum).toBe("");
    expect(helpLinks().map((l) => l.id)).not.toContain("forum");
    expect(helpLinks().find((l) => l.id === "support")?.url).toBe(`mailto:${branding.links.supportEmail}`);
  });

  it.each([
    ["desktop", { mobile: false, ios: false, googlePlay: false }, true, false],
    ["Android from the Store", { mobile: true, ios: false, googlePlay: false }, true, true],
    ["Android from Google Play", { mobile: true, ios: false, googlePlay: true }, false, true],
    ["iPhone and iPad", { mobile: true, ios: true, googlePlay: false }, false, true],
  ])("shows the right store and privacy links: %s", (_name, app, store, privacy) => {
    const ids = helpLinks(app).map((l) => l.id);
    expect(ids.includes("store")).toBe(store);
    expect(ids.includes("privacy")).toBe(privacy);
    expect(ids).toContain("docs");
  });
});
